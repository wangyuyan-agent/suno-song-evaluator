"""离线核验固定的 Demucs 图。送入两套实现的是同一段合成立体声，不读取项目。"""

from __future__ import annotations

import argparse
import hashlib
import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

from songeval import demucs_worker as worker


def signal() -> np.ndarray:
    # 不同声像、泛音、短脉冲和数次起止，包含开头和最后的非零采样。
    t = np.arange(worker.FRAMES, dtype="d") / worker.RATE
    bass = 0.11 * np.sin(2 * np.pi * 110 * t + 0.25)
    high = 0.08 * np.sin(2 * np.pi * 349 * t + 0.7 * np.sin(28 * t))
    chord = sum(np.sin(2 * np.pi * f * t) for f in [164.81, 261.63, 329.63])
    chord *= 0.05 * np.exp(-2.8 * (t % 0.54))
    percussion = np.random.default_rng(2026).standard_normal(len(t))
    percussion *= 0.13 * np.exp(-40 * (t % 0.28))
    return np.stack(
        (
            bass + high + chord + 0.45 * percussion,
            bass + high + 0.3 * chord + percussion,
        ),
        axis=1,
    ).astype("f")


def run(path: Path, mode: str) -> None:
    import resource

    import onnxruntime as ort

    ort.disable_telemetry_events()
    samples = signal()
    start = time.perf_counter()
    cpu = time.process_time()
    if mode == "optimized":
        model = worker._session(path)
        output = worker.infer(model, samples)
    else:
        # 透传模式同样只运行经过校验的固定图，不接受其他 ONNX 或外部权重。
        if path.stat().st_size != worker.SIZE_BYTES:
            raise ValueError("权重长度不符")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != worker.SHA256:
            raise ValueError("权重摘要不符")
        options = ort.SessionOptions()
        options.intra_op_num_threads = min(4, os.cpu_count() or 1)
        options.inter_op_num_threads = 1
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        options.log_severity_level = 3
        model = ort.InferenceSession(
            data, sess_options=options, providers=["CPUExecutionProvider"]
        )
        del data
        output = model.run(None, {"mix": np.ascontiguousarray(samples.T[None])})[0]
        output = output[0].transpose(0, 2, 1)
    wall = time.perf_counter() - start
    cpu = time.process_time() - cpu
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform != "darwin":
        rss *= 1024
    print(
        f"{mode:<10}  {wall:.3f} s   CPU {cpu:.3f} s   RSS {rss / 2**20:.1f} MiB",
        file=sys.stderr,
    )
    sys.stdout.buffer.write(np.ascontiguousarray(output, dtype="<f4").data)


def measure(path: Path, mode: str) -> np.ndarray:
    from songeval.part_audio import _worker_environment

    args = [
        sys.executable,
        "-I",
        str(Path(__file__).resolve()),
        str(path),
        "--run",
        mode,
    ]
    result = subprocess.run(
        args, env=_worker_environment(), stdout=subprocess.PIPE, timeout=150, check=True
    )
    return np.frombuffer(result.stdout, "<f4").reshape(worker.STEMS, worker.FRAMES, 2)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument(
        "--run", choices=["original", "optimized"], help=argparse.SUPPRESS
    )
    args = parser.parse_args()
    if args.run:
        run(args.model, args.run)
        return
    # 每次都用独立进程，避免把前一次运行的 RSS 高水位计入后一次。
    a = measure(args.model, "original")
    b = measure(args.model, "optimized")
    error = a - b
    peak = float(np.max(np.abs(error)))
    snr = 10 * np.log10(
        (a * a).sum(dtype="d") / max((error * error).sum(dtype="d"), 1e-30)
    )
    print(f"6 轨逐样本  峰值绝对差 {peak:.7f}   信噪比 {snr:.2f} dB")
    if not np.isfinite(peak) or peak > 0.002 or not np.isfinite(snr) or snr < 55:
        raise SystemExit("原始图与本机实现的输出偏差超出容限")


if __name__ == "__main__":
    main()
