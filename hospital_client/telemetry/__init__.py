"""Module 13: Hospital-side hardware telemetry publisher reusing Module 8's ResourceMonitor."""
from hospital_client.telemetry.publisher import TelemetryPublisher, build_telemetry_payload

__all__ = ["TelemetryPublisher", "build_telemetry_payload"]
