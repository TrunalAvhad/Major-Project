import React, { useEffect } from 'react';
import { useUiStore } from '../stores/uiStore';
import { useMLStore } from '../stores/mlStore';
import { useFederationStore } from '../stores/federationStore';
import { useAuthStore, selectHospitalId } from '../stores/authStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { FlowerSteps } from '../components/federation/FlowerSteps';
import TrainingMonitor from '../components/training/TrainingMonitor';
import PrivacyNotice from '../components/common/PrivacyNotice';
import { LiveHardwareTelemetryPanel } from '../components/telemetry/LiveHardwareTelemetryPanel';
import { TelemetryHistoryPanel } from '../components/charts/TelemetryCharts';
import { Activity, Award } from 'lucide-react';

const TrainingMonitorView = () => {
  const setActiveTab = useUiStore((s) => s.setActiveScreen);
  const hospitalId = useAuthStore(selectHospitalId);
  const { trainingJob, stopTraining, setLastRunId } = useMLStore();
  // Flower jobs: which federated step this machine is on (training below is the round's ordinary training job).
  const flowerConns = Object.values(useFederationStore((s) => s.flower)).filter((c) => c.state !== 'disconnected');
  const {
    live,
    history,
    sessions,
    filters,
    setFilters,
    loadLive,
    loadHistory,
    loadSessions,
    startRealtime,
  } = useTelemetryStore();

  useEffect(() => {
    loadLive();
    loadHistory();
    loadSessions();
    startRealtime();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleViewResults = () => {
    if (trainingJob?.result?.model_id) setLastRunId(trainingJob.result.model_id);
    setActiveTab('training_results');
  };

  return (
    <div style={{ padding: '20px', overflowY: 'auto', height: '100%', display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <PrivacyNotice />

      {flowerConns.map((c) => (
        <div key={c.job_id}><FlowerSteps status={c} /></div>
      ))}

      <div className="card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Activity size={18} color="var(--accent-teal)" />
              <h2 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)' }}>Module 7: Local Training Execution Monitor</h2>
            </div>
            <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px' }}>
              Live output of the local PyTorch training process: per-epoch loss and accuracy, and the process log.
            </p>
          </div>
          {trainingJob?.status === 'succeeded' && (
            <button onClick={handleViewResults} className="btn btn-teal"><Award size={14} /> View Final TrainingResult</button>
          )}
        </div>
      </div>

      <TrainingMonitor job={trainingJob} onHalt={stopTraining} onViewResults={handleViewResults} />

      <LiveHardwareTelemetryPanel
        nodes={live.data?.nodes || []}
        staleThresholdSeconds={live.data?.stale_threshold_seconds || 15}
        compact
        title={`Own Node Hardware Telemetry (${hospitalId || 'Local'})`}
      />

      <TelemetryHistoryPanel
        historyResource={history}
        sessionsResource={sessions}
        filters={filters}
        onChangeFilters={setFilters}
        onRefresh={(patch) => {
          loadHistory(patch);
          loadSessions(patch);
        }}
        lockedHospitalId={hospitalId}
      />
    </div>
  );
};

export default TrainingMonitorView;
