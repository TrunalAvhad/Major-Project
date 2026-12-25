import React, { useState } from 'react';
import { History, ChevronDown, ChevronRight, RefreshCw, ShieldCheck, Cpu } from 'lucide-react';
import { getRoundHistoryDetail } from '../../services/federationService';
import { statusBadge, fmtDate } from '../common/Notice';

const fmtDuration = (sec) => {
  if (sec == null) return 'Not recorded';
  const s = Math.round(Number(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m < 60 ? `${m}m ${rem}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

const fmtPct = (v, digits = 1) => (v == null ? 'Not recorded' : `${(Number(v) * (digits === 2 ? 100 : 1)).toFixed(digits === 2 ? 1 : digits)}%`);
const fmtEvalPct = (v) => (v == null ? 'Not evaluated' : `${(Number(v) * 100).toFixed(2)}%`);

/**
 * Admin: Historical Federation Round & Resource Metrics (Module 14 SQLite).
 * Displays persisted per-round federation lifecycle, evaluation, promotion, DP, and linked M13 resource metrics
 * cleanly separated from live telemetry. Never fabricates unrecorded values.
 */
export const FederationRoundHistoryPanel = ({
  historyResource,
  onRefresh,
  filters = {},
}) => {
  const [expandedRoundId, setExpandedRoundId] = useState(null);
  const [detailByRound, setDetailByRound] = useState({});
  const [detailLoading, setDetailLoading] = useState(false);

  const payload = historyResource?.data || {};
  const rounds = Array.isArray(payload.rounds) ? payload.rounds : [];
  const hospitalNames = payload.hospital_names || {};
  const loading = historyResource?.status === 'loading';
  const error = historyResource?.error;

  const toggleExpand = async (roundId) => {
    if (expandedRoundId === roundId) {
      setExpandedRoundId(null);
      return;
    }
    setExpandedRoundId(roundId);
    if (!detailByRound[roundId]) {
      setDetailLoading(true);
      try {
        const res = await getRoundHistoryDetail(roundId);
        setDetailByRound((prev) => ({ ...prev, [roundId]: res }));
      } catch (err) {
        setDetailByRound((prev) => ({ ...prev, [roundId]: { error: err.message } }));
      } finally {
        setDetailLoading(false);
      }
    }
  };

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
        <div>
          <div className="card-title">
            <History size={15} color="var(--accent-teal)" /> Historical Federation Round &amp; Resource Metrics (Module 14 SQLite)
          </div>
          <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
            Persisted round outcomes, durations, evaluations, promotion decisions, and linked hardware telemetry in <span className="font-mono">federation_metadata.db</span> ({payload.total_count ?? rounds.length} round(s))
            {filters.federation_job_id ? ` · Filtered to ${filters.federation_job_id}` : ''}
          </div>
        </div>
        <button className="btn btn-secondary" style={{ padding: '4px 10px', fontSize: '11px' }} onClick={() => onRefresh?.()} disabled={loading}>
          <RefreshCw size={12} className={loading ? 'spin' : ''} /> Refresh
        </button>
      </div>

      {error && (
        <div style={{ padding: '8px 12px', borderRadius: '6px', background: 'var(--status-danger-bg)', color: 'var(--status-danger)', fontSize: '12px' }}>
          {error}
        </div>
      )}

      {rounds.length === 0 ? (
        <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '16px', textAlign: 'center', background: 'var(--bg-nested)', borderRadius: '6px' }}>
          {loading ? 'Loading historical federation round metrics...' : 'No federation round records match the current filters.'}
        </div>
      ) : (
        <div className="table-container">
          <table className="fl-table">
            <thead>
              <tr>
                <th></th>
                <th>Job / Round</th>
                <th>Status</th>
                <th>Hospitals (OK / Fail)</th>
                <th>Round / Agg Duration</th>
                <th>Global Model &amp; Eval</th>
                <th>Promotion</th>
                <th>Resource Telemetry (Avg CPU · GPU · Max VRAM)</th>
              </tr>
            </thead>
            <tbody>
              {rounds.map((r) => {
                const isOpen = expandedRoundId === r.round_id;
                const detail = detailByRound[r.round_id];
                const hasTelemetry = Number(r.telemetry_sample_count || 0) > 0;
                return (
                  <React.Fragment key={r.round_id}>
                    <tr onClick={() => toggleExpand(r.round_id)} style={{ cursor: 'pointer' }}>
                      <td style={{ width: '24px' }}>
                        {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </td>
                      <td>
                        <div className="font-mono" style={{ fontSize: '11px', fontWeight: 700 }}>
                          {r.federation_job_id} · R{r.round_number}
                        </div>
                        <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
                          {r.job_task || '-'} · {r.job_architecture || '-'} · {r.round_id}
                        </div>
                      </td>
                      <td>
                        <span className={statusBadge(r.round_status)} style={{ fontSize: '10px' }}>
                          {r.round_status}
                        </span>
                      </td>
                      <td className="font-mono" style={{ fontSize: '11px' }}>
                        {r.participating_hospital_count ?? 0} part ·{' '}
                        <span style={{ color: 'var(--status-healthy)' }}>{r.successful_update_count ?? 0} ok</span> /{' '}
                        <span style={{ color: (r.failed_update_count || 0) > 0 ? 'var(--status-danger)' : 'var(--text-muted)' }}>
                          {r.failed_update_count ?? 0} fail
                        </span>
                      </td>
                      <td className="font-mono" style={{ fontSize: '11px' }}>
                        <div>{fmtDuration(r.round_duration_seconds)}</div>
                        <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
                          Agg: {fmtDuration(r.aggregation_duration_seconds)}
                          {r.local_training_duration_seconds != null ? ` · Train: ${fmtDuration(r.local_training_duration_seconds)}` : ''}
                        </div>
                      </td>
                      <td className="font-mono" style={{ fontSize: '11px' }}>
                        <div>{r.global_model_id ? `v${r.global_model_version} (${r.aggregation_method || '-'})` : 'No model'}</div>
                        <div style={{ fontSize: '10px', color: 'var(--accent-teal)' }}>
                          {r.evaluation_accuracy != null
                            ? `Acc ${fmtEvalPct(r.evaluation_accuracy)} · F1 ${fmtEvalPct(r.evaluation_f1)}`
                            : 'Eval: Not recorded'}
                        </div>
                      </td>
                      <td>
                        {r.promotion_decision ? (
                          <span className={`badge ${r.promotion_decision === 'PROMOTED' ? 'badge-healthy' : 'badge-neutral'}`} style={{ fontSize: '10px' }}>
                            {r.promotion_decision}
                          </span>
                        ) : (
                          <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>-</span>
                        )}
                      </td>
                      <td className="font-mono" style={{ fontSize: '11px' }}>
                        {hasTelemetry ? (
                          <div>
                            CPU {fmtPct(r.avg_cpu_percent)} · GPU {r.avg_gpu_utilization_percent != null ? `${r.avg_gpu_utilization_percent}%` : 'N/A'} ·{' '}
                            {r.max_vram_used_mb != null ? `${(r.max_vram_used_mb / 1024).toFixed(2)} GB` : 'VRAM N/A'}
                            <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>{r.telemetry_sample_count} sample(s)</div>
                          </div>
                        ) : (
                          <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>No telemetry recorded</span>
                        )}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={8} style={{ background: 'var(--bg-nested)', padding: '12px 16px' }}>
                          {detailLoading && !detail ? (
                            <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Loading round details...</div>
                          ) : detail?.error ? (
                            <div style={{ fontSize: '11px', color: 'var(--status-danger)' }}>{detail.error}</div>
                          ) : detail ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '11px' }}>
                              <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', color: 'var(--text-secondary)' }}>
                                <span>Started: <strong className="font-mono">{fmtDate(r.round_started_at)}</strong></span>
                                <span>Completed: <strong className="font-mono">{fmtDate(r.round_completed_at)}</strong></span>
                                {r.dp_entry_count > 0 && (
                                  <span style={{ color: '#60a5fa' }}>
                                    <ShieldCheck size={12} style={{ verticalAlign: 'middle', marginRight: '3px' }} />
                                    DP ε max round {Number(r.dp_max_round_epsilon).toFixed(3)} · cumulative {Number(r.dp_max_cumulative_epsilon).toFixed(3)}
                                  </span>
                                )}
                              </div>

                              {(detail.evaluations || []).length > 0 && (
                                <div>
                                  <strong>Evaluation metrics:</strong>{' '}
                                  {detail.evaluations.map((e) => (
                                    <span key={e.evaluation_id} className="font-mono" style={{ marginRight: '12px' }}>
                                      {e.evaluation_id}: Acc {(e.accuracy * 100).toFixed(2)}%, Prec {(e.precision * 100).toFixed(2)}%, Rec {(e.recall * 100).toFixed(2)}%, F1 {(e.f1 * 100).toFixed(2)}% ({e.sample_count} samples)
                                    </span>
                                  ))}
                                </div>
                              )}

                              {(detail.updates || []).length > 0 && (
                                <div>
                                  <div style={{ fontWeight: 600, marginBottom: '4px' }}>Submitted Hospital Updates:</div>
                                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                    {detail.updates.map((u) => (
                                      <span key={u.update_id} style={{ padding: '4px 8px', borderRadius: '4px', background: 'var(--bg-card)', border: '1px solid var(--border-subtle)' }}>
                                        <strong>{hospitalNames[u.participant_id] || u.participant_id}</strong> ({u.participant_id}) ·{' '}
                                        <span className="font-mono">{u.status}</span> · Sec: {u.security_status} · {u.num_train_samples} imgs
                                      </span>
                                    ))}
                                  </div>
                                </div>
                              )}

                              {(detail.hospital_resources || []).length > 0 && (
                                <div>
                                  <div style={{ fontWeight: 600, marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '5px' }}>
                                    <Cpu size={12} color="var(--accent-teal)" /> Per-Hospital Resource Metrics for {r.round_id}:
                                  </div>
                                  <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                                    {detail.hospital_resources.map((hr) => (
                                      <div key={hr.hospital_identifier} style={{ padding: '6px 10px', borderRadius: '6px', background: 'var(--bg-card)', border: '1px solid var(--border-subtle)' }}>
                                        <div style={{ fontWeight: 600 }}>{hospitalNames[hr.hospital_identifier] || hr.hospital_identifier} ({hr.hospital_identifier})</div>
                                        <div className="font-mono" style={{ fontSize: '10px', color: 'var(--text-secondary)' }}>
                                          Samples: {hr.sample_count} (live: {hr.live_sample_count}, imported: {hr.imported_sample_count}) ·
                                          CPU avg/max: {hr.avg_cpu_percent ?? 'N/A'}% / {hr.max_cpu_percent ?? 'N/A'}% ·
                                          RAM avg: {hr.avg_ram_percent ?? 'N/A'}% ·
                                          GPU avg/max: {hr.avg_gpu_utilization_percent ?? 'N/A'}% / {hr.max_gpu_utilization_percent ?? 'N/A'}% ·
                                          Max VRAM: {hr.max_vram_used_mb != null ? `${(hr.max_vram_used_mb / 1024).toFixed(2)} GB` : 'N/A'}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          ) : null}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

export default FederationRoundHistoryPanel;
