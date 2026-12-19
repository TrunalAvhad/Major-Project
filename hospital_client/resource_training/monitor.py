"""
ResourceMonitor: samples CPU/RAM/VRAM on a background thread while Module 7's
Trainer.run() executes normally in the foreground. Module 7 is never
modified or wrapped internally - this only observes the process/GPU from
the outside at a configurable interval, so overhead stays low and Module 7's
training loop is untouched (see docs/module8_readme.md limitations: this is
run-level observation, not an in-loop callback).
"""
from datetime import datetime, timezone
import platform
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional

import psutil
import torch

from hospital_client.resource_training import hardware
from hospital_client.resource_training.policy import ResourcePolicy

_probe_unavailable = False  # cached across samples so we don't retry a failing probe every tick


def _sample_gpu_utilization(timeout_seconds: float) -> Optional[float]:
    global _probe_unavailable
    if _probe_unavailable or not torch.cuda.is_available():
        return None
    value = hardware.detect_gpu_utilization(timeout_seconds)
    if value is None:
        _probe_unavailable = True  # no nvidia-smi on this machine - stop retrying every tick
        return None
    return value


def _sample_vram_info() -> Dict[str, Optional[float]]:
    """Returns actual device VRAM (total, used, free, percent) via torch.cuda.mem_get_info.
    Does NOT substitute PyTorch's caching-allocator reserved VRAM or fabricate 0 when unavailable.
    """
    if not torch.cuda.is_available():
        return {
            "vram_total_mb": None,
            "vram_used_mb": None,
            "vram_free_mb": None,
            "vram_utilization_percent": None,
        }
    try:
        free_bytes, total_bytes = torch.cuda.mem_get_info(0)
        total_mb = total_bytes / (1024 ** 2)
        free_mb = free_bytes / (1024 ** 2)
        used_mb = max(0.0, (total_bytes - free_bytes) / (1024 ** 2))
        util_pct = (used_mb / total_mb * 100.0) if total_mb > 0 else None
        return {
            "vram_total_mb": round(total_mb, 2),
            "vram_used_mb": round(used_mb, 2),
            "vram_free_mb": round(free_mb, 2),
            "vram_utilization_percent": round(util_pct, 2) if util_pct is not None else None,
        }
    except Exception:
        return {
            "vram_total_mb": None,
            "vram_used_mb": None,
            "vram_free_mb": None,
            "vram_utilization_percent": None,
        }


@dataclass
class MonitorSummary:
    sample_count: int
    peak_cpu_percent: Optional[float]
    average_cpu_percent: Optional[float]
    peak_ram_mb: Optional[float]
    peak_vram_mb: Optional[float]
    peak_gpu_utilization_percent: Optional[float]
    gpu_utilization_available: bool
    duration_seconds: float

    def to_dict(self) -> Dict[str, Any]:
        return {
            "sample_count": self.sample_count,
            "peak_cpu_percent": self.peak_cpu_percent,
            "average_cpu_percent": self.average_cpu_percent,
            "peak_ram_mb": self.peak_ram_mb,
            "peak_vram_mb": self.peak_vram_mb,
            "peak_gpu_utilization_percent": self.peak_gpu_utilization_percent,
            "gpu_utilization_available": self.gpu_utilization_available,
            "duration_seconds": self.duration_seconds,
        }


class ResourceMonitor:
    def __init__(
        self,
        policy: ResourcePolicy,
        device_type: str = "cpu",
        on_sample: Optional[Callable[[Dict[str, Any]], None]] = None,
        storage_path: str = ".",
        process_pid_supplier: Optional[Callable[[], Optional[int]]] = None,
    ):
        self.interval = policy.monitor_interval_seconds
        self.device_type = device_type
        self.gpu_utilization_probe_timeout_seconds = policy.gpu_utilization_probe_timeout_seconds
        self.on_sample = on_sample
        self.storage_path = storage_path
        self.process_pid_supplier = process_pid_supplier
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._cpu_samples: List[float] = []
        self._ram_samples_mb: List[float] = []
        self._vram_samples_mb: List[float] = []
        self._gpu_util_samples: List[float] = []
        self._latest_snapshot: Optional[Dict[str, Any]] = None
        self._started_at: Optional[float] = None
        self._stopped_at: Optional[float] = None
        # Static CPU/GPU labels cached once per monitor instance
        try:
            cpu_info = hardware.detect_cpu()
        except Exception:
            cpu_info = {"processor": None, "physical_cores": None, "logical_cores": None}
        self._cpu_meta = {
            "processor": cpu_info.get("processor"),
            "physical_cores": cpu_info.get("physical_cores"),
            "logical_cores": cpu_info.get("logical_cores"),
        }
        try:
            gpu_info = hardware.detect_gpu()
        except Exception:
            gpu_info = {"cuda_available": False, "gpu_name": None}
        self._gpu_meta = {
            "cuda_available": bool(gpu_info.get("cuda_available")),
            "gpu_name": gpu_info.get("gpu_name"),
        }
        self._system_meta = {
            "os_info": platform.platform(),
            "python_version": platform.python_version(),
            "pytorch_version": getattr(torch, "__version__", None),
            "cuda_available": bool(torch.cuda.is_available()),
            "cuda_version": getattr(torch.version, "cuda", None) if torch.cuda.is_available() else None,
        }
        # Prime psutil cpu_percent so first sample is meaningful rather than always 0.0
        try:
            psutil.cpu_percent(interval=None)
        except Exception:
            pass

    def _sample_once(self) -> Dict[str, Any]:
        cpu_pct: Optional[float]
        try:
            cpu_pct = float(psutil.cpu_percent(interval=None))
        except Exception:
            cpu_pct = None

        cpu_freq_mhz: Optional[float] = None
        try:
            freq = psutil.cpu_freq()
            if freq and freq.current is not None:
                cpu_freq_mhz = round(float(freq.current), 2)
        except Exception:
            pass

        ram_total_mb: Optional[float] = None
        ram_used_mb: Optional[float] = None
        ram_avail_mb: Optional[float] = None
        ram_pct: Optional[float] = None
        try:
            vm = psutil.virtual_memory()
            ram_total_mb = round(vm.total / (1024 ** 2), 2)
            ram_used_mb = round(vm.used / (1024 ** 2), 2)
            ram_avail_mb = round(vm.available / (1024 ** 2), 2)
            ram_pct = round(float(vm.percent), 2)
        except Exception:
            pass

        disk_total_gb: Optional[float] = None
        disk_used_gb: Optional[float] = None
        disk_pct: Optional[float] = None
        try:
            du = psutil.disk_usage(self.storage_path)
            disk_total_gb = round(du.total / (1024 ** 3), 2)
            disk_used_gb = round(du.used / (1024 ** 3), 2)
            disk_pct = round(float(du.percent), 2)
        except Exception:
            pass

        net_sent_mb: Optional[float] = None
        net_recv_mb: Optional[float] = None
        try:
            nio = psutil.net_io_counters()
            if nio is not None:
                net_sent_mb = round(nio.bytes_sent / (1024 ** 2), 2)
                net_recv_mb = round(nio.bytes_recv / (1024 ** 2), 2)
        except Exception:
            pass

        proc_mem_mb: Optional[float] = None
        try:
            pid = self.process_pid_supplier() if self.process_pid_supplier else None
            proc = psutil.Process(pid) if pid else psutil.Process()
            proc_mem_mb = round(proc.memory_info().rss / (1024 ** 2), 2)
        except Exception:
            pass

        cuda_avail = torch.cuda.is_available()
        vram_info = _sample_vram_info() if cuda_avail else {
            "vram_total_mb": None,
            "vram_used_mb": None,
            "vram_free_mb": None,
            "vram_utilization_percent": None,
        }
        gpu_util: Optional[float] = None
        if cuda_avail:
            gpu_util = _sample_gpu_utilization(self.gpu_utilization_probe_timeout_seconds)

        snapshot = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "cpu": {
                **self._cpu_meta,
                "frequency_mhz": cpu_freq_mhz,
                "utilization_percent": round(cpu_pct, 2) if cpu_pct is not None else None,
            },
            "ram": {
                "total_mb": ram_total_mb,
                "used_mb": ram_used_mb,
                "available_mb": ram_avail_mb,
                "utilization_percent": ram_pct,
            },
            "gpu": {
                "cuda_available": bool(cuda_avail),
                "gpu_name": self._gpu_meta.get("gpu_name") if cuda_avail else None,
                "gpu_utilization_percent": round(gpu_util, 2) if gpu_util is not None else None,
                **vram_info,
            },
            "disk": {
                "total_gb": disk_total_gb,
                "used_gb": disk_used_gb,
                "utilization_percent": disk_pct,
            },
            "network": {
                "sent_mb": net_sent_mb,
                "received_mb": net_recv_mb,
            },
            "process_memory_mb": proc_mem_mb,
            "system": dict(self._system_meta),
        }

        with self._lock:
            if cpu_pct is not None:
                self._cpu_samples.append(cpu_pct)
            if ram_used_mb is not None:
                self._ram_samples_mb.append(ram_used_mb)
            if self.device_type == "cuda" and cuda_avail:
                if vram_info["vram_used_mb"] is not None:
                    self._vram_samples_mb.append(vram_info["vram_used_mb"])
                if gpu_util is not None:
                    self._gpu_util_samples.append(gpu_util)
            self._latest_snapshot = snapshot

        if self.on_sample is not None:
            try:
                self.on_sample(snapshot)
            except Exception:
                pass
        return snapshot

    def latest_snapshot(self) -> Optional[Dict[str, Any]]:
        with self._lock:
            return dict(self._latest_snapshot) if self._latest_snapshot is not None else None

    def _run(self) -> None:
        while not self._stop_event.wait(self.interval):
            self._sample_once()

    def start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_event.clear()
            self._started_at = time.monotonic()
        self._sample_once()  # at least one sample even for very short runs
        with self._lock:
            if self._stop_event.is_set():
                return
            self._thread = threading.Thread(target=self._run, daemon=True)
            self._thread.start()

    def stop(self) -> MonitorSummary:
        self._stop_event.set()
        with self._lock:
            thread = self._thread
            self._thread = None
        if thread is not None and thread.is_alive():
            thread.join(timeout=self.interval * 2 + 1.0)
        self._stopped_at = time.monotonic()
        self._sample_once()  # final sample

        with self._lock:
            duration = (self._stopped_at - self._started_at) if self._started_at else 0.0
            return MonitorSummary(
                sample_count=len(self._cpu_samples),
                peak_cpu_percent=max(self._cpu_samples) if self._cpu_samples else None,
                average_cpu_percent=(sum(self._cpu_samples) / len(self._cpu_samples)) if self._cpu_samples else None,
                peak_ram_mb=max(self._ram_samples_mb) if self._ram_samples_mb else None,
                peak_vram_mb=max(self._vram_samples_mb) if self._vram_samples_mb else None,
                peak_gpu_utilization_percent=max(self._gpu_util_samples) if self._gpu_util_samples else None,
                gpu_utilization_available=bool(self._gpu_util_samples),
                duration_seconds=duration,
            )
