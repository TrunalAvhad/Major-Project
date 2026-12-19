"""
Module 13 Telemetry Publisher: publishes real-time local CPU/RAM/GPU/VRAM
hardware telemetry sampled by Module 8's ResourceMonitor to the central
MedFL backend over authenticated HTTPS (Module 11 TLS).

Never transmits medical images, patient data, dataset paths, or model weights.
"""
import json
import os
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Optional

import torch

from hospital_client.resource_training.monitor import ResourceMonitor
from hospital_client.resource_training.policy import ResourcePolicy, default_policy

DEFAULT_INTERVAL_SECONDS = float(os.environ.get("TELEMETRY_INTERVAL_SECONDS", "3.0"))
DEFAULT_IDLE_INTERVAL_SECONDS = float(
    os.environ.get("TELEMETRY_IDLE_INTERVAL_SECONDS", os.environ.get("TELEMETRY_HEARTBEAT_INTERVAL_SECONDS", "10.0"))
)
MIN_INTERVAL_SECONDS = 0.2
MAX_RETRIES = 2
RETRY_BACKOFF_SECONDS = 0.5
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _resolve_ca_path(ca_path: Optional[str] = None) -> Optional[str]:
    explicit = ca_path or os.environ.get("ML_BACKEND_CA") or os.environ.get("FLOWER_CA")
    if explicit:
        return explicit
    default_ca = os.path.join(REPO_ROOT, "certs", "ca.pem")
    return default_ca if os.path.isfile(default_ca) else None


def _build_ssl_context(backend_url: str, ca_path: Optional[str] = None) -> Optional[ssl.SSLContext]:
    if not backend_url.startswith("https://"):
        return None
    resolved_ca = _resolve_ca_path(ca_path)
    if resolved_ca:
        if not os.path.isfile(resolved_ca):
            raise FileNotFoundError(f"Configured ML_BACKEND_CA file not found: '{resolved_ca}'")
        ctx = ssl.create_default_context(cafile=resolved_ca)
    else:
        ctx = ssl.create_default_context()
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    return ctx


def _default_post(url: str, body_bytes: bytes, token: str, ca_path: Optional[str] = None, timeout: float = 5.0) -> int:
    req = urllib.request.Request(
        url,
        data=body_bytes,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
        },
    )
    ctx = _build_ssl_context(url, ca_path=ca_path)
    if ctx is not None:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            return resp.status
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.status


def _sanitize_number(value: Any, min_val: Optional[float] = None, max_val: Optional[float] = None) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if num != num or num in (float("inf"), float("-inf")):
        return None
    if min_val is not None and num < min_val:
        return None
    if max_val is not None and num > max_val:
        return None
    return round(num, 2)


def build_telemetry_payload(
    snapshot: Dict[str, Any],
    *,
    training_status: str = "TRAINING",
    training_run_id: Optional[str] = None,
    federation_job_id: Optional[str] = None,
    round_id: Optional[str] = None,
    request_id: Optional[str] = None,
    training_epoch: Optional[int] = None,
    total_epochs: Optional[int] = None,
    training_step: Optional[int] = None,
    error_info: Optional[str] = None,
    include_metadata: bool = True,
) -> Dict[str, Any]:
    """Converts a Module 8 ResourceMonitor snapshot into a bounded, PHI-free Module 13 payload.
    Unavailable metrics remain explicit `None` (`null` in JSON) - never fabricated as 0.
    """
    cpu = snapshot.get("cpu") or {}
    ram = snapshot.get("ram") or {}
    gpu = snapshot.get("gpu") or {}
    disk = snapshot.get("disk") or {}
    net = snapshot.get("network") or {}
    sys_info = snapshot.get("system") or {}
    cuda_available = bool(gpu.get("cuda_available"))

    metrics: Dict[str, Any] = {
        "cpu_percent": _sanitize_number(cpu.get("utilization_percent"), 0.0, 100.0),
        "cpu_cores": cpu.get("logical_cores"),
        "cpu_frequency_mhz": _sanitize_number(cpu.get("frequency_mhz"), 0.0),
        "ram_total_mb": _sanitize_number(ram.get("total_mb"), 0.0),
        "ram_percent": _sanitize_number(ram.get("utilization_percent"), 0.0, 100.0),
        "ram_used_mb": _sanitize_number(ram.get("used_mb"), 0.0),
        "ram_available_mb": _sanitize_number(ram.get("available_mb"), 0.0),
        "gpu_available": cuda_available,
        "gpu_name": gpu.get("gpu_name") if cuda_available else None,
        "gpu_percent": _sanitize_number(gpu.get("gpu_utilization_percent"), 0.0, 100.0) if cuda_available else None,
        "gpu_memory_total_mb": _sanitize_number(gpu.get("vram_total_mb"), 0.0) if cuda_available else None,
        "vram_used_mb": _sanitize_number(gpu.get("vram_used_mb"), 0.0) if cuda_available else None,
        "vram_free_mb": _sanitize_number(gpu.get("vram_free_mb"), 0.0) if cuda_available else None,
        "vram_percent": _sanitize_number(gpu.get("vram_utilization_percent"), 0.0, 100.0) if cuda_available else None,
        "disk_total_gb": _sanitize_number(disk.get("total_gb"), 0.0),
        "disk_used_gb": _sanitize_number(disk.get("used_gb"), 0.0),
        "disk_percent": _sanitize_number(disk.get("utilization_percent"), 0.0, 100.0),
        "network_sent_mb": _sanitize_number(net.get("sent_mb"), 0.0),
        "network_received_mb": _sanitize_number(net.get("received_mb"), 0.0),
        "process_memory_mb": _sanitize_number(snapshot.get("process_memory_mb"), 0.0),
    }

    payload: Dict[str, Any] = {
        "timestamp": snapshot.get("timestamp"),
        "training_status": training_status,
        "training_run_id": training_run_id,
        "federation_job_id": federation_job_id,
        "round_id": round_id,
        "request_id": request_id,
        "training_epoch": training_epoch,
        "total_epochs": total_epochs,
        "training_step": training_step,
        "error_info": str(error_info)[:500] if error_info else None,
        "metrics": metrics,
    }

    if include_metadata:
        payload["hardware_metadata"] = {
            "cpu_model": cpu.get("processor"),
            "cpu_physical_cores": cpu.get("physical_cores"),
            "cpu_logical_cores": cpu.get("logical_cores"),
            "ram_total_mb": _sanitize_number(ram.get("total_mb"), 0.0),
            "gpu_available": cuda_available,
            "gpu_name": gpu.get("gpu_name") if cuda_available else None,
            "vram_total_mb": _sanitize_number(gpu.get("vram_total_mb"), 0.0) if cuda_available else None,
            "os_info": sys_info.get("os_info"),
            "python_version": sys_info.get("python_version"),
            "pytorch_version": sys_info.get("pytorch_version"),
            "cuda_available": bool(sys_info.get("cuda_available", cuda_available)),
            "cuda_version": sys_info.get("cuda_version") if cuda_available else None,
        }

    return payload


class TelemetryPublisher:
    """Background publisher that streams Module 8 ResourceMonitor snapshots to the backend.

    - Prevents duplicate threads across start() calls.
    - Non-blocking relative to local training.
    - Latest-value delivery with bounded retries; never stores raw data or logs tokens.
    """

    def __init__(
        self,
        backend_url: str,
        token_supplier: Callable[[], Optional[str]],
        *,
        training_status: str = "TRAINING",
        training_run_id: Optional[str] = None,
        federation_job_id: Optional[str] = None,
        round_id: Optional[str] = None,
        request_id: Optional[str] = None,
        interval_seconds: Optional[float] = None,
        idle_interval_seconds: Optional[float] = None,
        policy: Optional[ResourcePolicy] = None,
        monitor: Optional[ResourceMonitor] = None,
        ca_path: Optional[str] = None,
        post_fn: Optional[Callable[[str, bytes, str], Any]] = None,
        progress_supplier: Optional[Callable[[], Dict[str, Any]]] = None,
        process_pid_supplier: Optional[Callable[[], Optional[int]]] = None,
    ):
        self.backend_url = backend_url.rstrip("/")
        self.endpoint = f"{self.backend_url}/telemetry/hardware"
        self.token_supplier = token_supplier
        self.training_status = training_status or "TRAINING"
        self.training_run_id = training_run_id
        self.federation_job_id = federation_job_id
        self.round_id = round_id
        self.request_id = request_id
        self.progress_supplier = progress_supplier
        self.process_pid_supplier = process_pid_supplier

        raw_interval = float(os.environ.get("TELEMETRY_INTERVAL_SECONDS", str(DEFAULT_INTERVAL_SECONDS))) if interval_seconds is None else float(interval_seconds)
        self.interval_seconds = max(MIN_INTERVAL_SECONDS, raw_interval)
        if idle_interval_seconds is not None:
            self.idle_interval_seconds = max(MIN_INTERVAL_SECONDS, float(idle_interval_seconds))
        elif interval_seconds is not None:
            self.idle_interval_seconds = self.interval_seconds
        else:
            self.idle_interval_seconds = max(MIN_INTERVAL_SECONDS, float(os.environ.get("TELEMETRY_IDLE_INTERVAL_SECONDS", str(DEFAULT_IDLE_INTERVAL_SECONDS))))
        self.ca_path = ca_path
        self._post_fn = post_fn

        self._policy = policy or default_policy()
        # Sample at least as frequently as we publish, without breaking Module 8's default 1s sampling
        if self._policy.monitor_interval_seconds > self.interval_seconds:
            self._policy.monitor_interval_seconds = self.interval_seconds
        device_type = "cuda" if torch.cuda.is_available() else "cpu"
        self._owns_monitor = monitor is None
        self.monitor = monitor or ResourceMonitor(
            self._policy,
            device_type=device_type,
            process_pid_supplier=lambda: self.process_pid_supplier() if self.process_pid_supplier else None,
        )

        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._wakeup_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._running = False
        self._metadata_sent = False
        self._sent_count = 0
        self._error_count = 0
        self._last_error: Optional[str] = None

    def is_running(self) -> bool:
        with self._lock:
            return self._running and self._thread is not None and self._thread.is_alive()

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "running": self._running,
                "training_status": self.training_status,
                "training_run_id": self.training_run_id,
                "federation_job_id": self.federation_job_id,
                "round_id": self.round_id,
                "sent_count": self._sent_count,
                "error_count": self._error_count,
                "last_error": self._last_error,
            }

    def set_context(
        self,
        *,
        training_status: str = "IDLE",
        training_run_id: Optional[str] = None,
        federation_job_id: Optional[str] = None,
        round_id: Optional[str] = None,
        request_id: Optional[str] = None,
        progress_supplier: Optional[Callable[[], Dict[str, Any]]] = None,
        process_pid_supplier: Optional[Callable[[], Optional[int]]] = None,
    ) -> None:
        with self._lock:
            self.training_status = training_status or "IDLE"
            self.training_run_id = training_run_id
            self.federation_job_id = federation_job_id
            self.round_id = round_id
            self.request_id = request_id
            self.progress_supplier = progress_supplier
            self.process_pid_supplier = process_pid_supplier
        # Force an immediate fresh publish with the updated training context
        if self.is_running():
            self._wakeup_event.set()

    def clear_training_context(self, final_status: str = "COMPLETED", error_info: Optional[str] = None) -> None:
        """Publishes a single terminal sample for the finishing run and returns to IDLE heartbeat."""
        if self.is_running():
            try:
                self._publish_once(training_status=final_status, error_info_override=error_info, retries=0)
            except Exception:
                pass
        self.set_context(training_status="IDLE")

    def start(self) -> None:
        with self._lock:
            if self._running and self._thread is not None and self._thread.is_alive():
                return
            self._stop_event.clear()
            self._wakeup_event.clear()
            self._running = True
            self._metadata_sent = False

        if self._owns_monitor:
            self.monitor.start()

        with self._lock:
            if self._stop_event.is_set():
                self._running = False
                return
            self._thread = threading.Thread(target=self._run_loop, name="medfl-telemetry-publisher", daemon=True)
            self._thread.start()

    def _run_loop(self) -> None:
        # Publish initial snapshot immediately on background thread
        if not self._stop_event.is_set():
            with self._lock:
                status = self.training_status
            self._publish_once(training_status=status)
        while not self._stop_event.is_set():
            with self._lock:
                status = self.training_status
            wait_sec = self.interval_seconds if status in ("TRAINING", "PREPROCESSING") else self.idle_interval_seconds
            woke = self._wakeup_event.wait(wait_sec)
            self._wakeup_event.clear()
            if self._stop_event.is_set():
                break
            with self._lock:
                status = self.training_status
            if woke or not self._stop_event.is_set():
                self._publish_once(training_status=status)

    def _send_bytes(self, body_bytes: bytes, token: str, retries: int = MAX_RETRIES) -> bool:
        for attempt in range(retries + 1):
            try:
                if self._post_fn is not None:
                    self._post_fn(self.endpoint, body_bytes, token)
                else:
                    _default_post(self.endpoint, body_bytes, token, ca_path=self.ca_path)
                with self._lock:
                    self._last_error = None
                return True
            except urllib.error.HTTPError as e:
                detail = ""
                try:
                    detail = e.read().decode("utf-8", errors="replace")[:200]
                except Exception:
                    detail = str(e.reason or "")
                msg = f"HTTP {e.code} {detail}".strip()
                with self._lock:
                    self._last_error = msg
                # 4xx client/auth/validation errors (except 429 rate-limit) are not retried
                if 400 <= e.code < 500 and e.code != 429:
                    sys.stderr.write(f"[telemetry] Rejected by backend ({msg}); skipping sample.\n")
                    return False
                if attempt < retries and not self._stop_event.is_set():
                    time.sleep(RETRY_BACKOFF_SECONDS * (attempt + 1))
                else:
                    sys.stderr.write(f"[telemetry] Backend error ({msg}); continuing.\n")
            except Exception as e:
                msg = f"{type(e).__name__}: {str(e)[:200]}"
                with self._lock:
                    self._last_error = msg
                if attempt < retries and not self._stop_event.is_set():
                    time.sleep(RETRY_BACKOFF_SECONDS * (attempt + 1))
                else:
                    sys.stderr.write(f"[telemetry] Delivery failed ({msg}); continuing.\n")
        return False

    def _publish_once(
        self,
        training_status: Optional[str] = None,
        retries: int = MAX_RETRIES,
        error_info_override: Optional[str] = None,
    ) -> bool:
        token = self.token_supplier() if self.token_supplier else None
        if not token:
            return False
        snapshot = self.monitor.latest_snapshot()
        if snapshot is None:
            snapshot = self.monitor._sample_once()

        with self._lock:
            include_meta = not self._metadata_sent
            effective_status = training_status or self.training_status or "IDLE"
            training_run_id = self.training_run_id
            federation_job_id = self.federation_job_id
            round_id = self.round_id
            request_id = self.request_id
            prog_fn = self.progress_supplier

        progress = {}
        if prog_fn is not None:
            try:
                progress = prog_fn() or {}
            except Exception:
                progress = {}
        payload = build_telemetry_payload(
            snapshot,
            training_status=effective_status,
            training_run_id=training_run_id,
            federation_job_id=federation_job_id,
            round_id=round_id,
            request_id=request_id,
            training_epoch=progress.get("training_epoch"),
            total_epochs=progress.get("total_epochs"),
            training_step=progress.get("training_step"),
            error_info=error_info_override if error_info_override is not None else progress.get("error_info"),
            include_metadata=include_meta,
        )
        body_bytes = json.dumps(payload).encode("utf-8")
        ok = self._send_bytes(body_bytes, token, retries=retries)
        with self._lock:
            if ok:
                self._sent_count += 1
                self._metadata_sent = True
            else:
                self._error_count += 1
        return ok

    def stop(self, final_status: Optional[str] = "COMPLETED") -> None:
        with self._lock:
            already_stopped = not self._running and self._thread is None
            self._running = False
            thread = self._thread
            self._thread = None
        self._stop_event.set()
        self._wakeup_event.set()
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=max(self.interval_seconds, 1.0) + 2.0)

        if self._owns_monitor and not already_stopped:
            try:
                self.monitor.stop()
            except Exception:
                pass

        if not already_stopped and final_status:
            try:
                # Single fast best-effort delivery for final completion/failure/cancel state
                self._publish_once(training_status=final_status, retries=0)
            except Exception:
                pass
