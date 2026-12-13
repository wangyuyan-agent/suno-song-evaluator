"""只处理一段立体声 PCM。由本地服务通过管道启动，退出时释放推理的临时内存。"""

from __future__ import annotations

import hashlib
import os
import sys
from pathlib import Path

import numpy as np
from scipy import fft

# StemSplitio/htdemucs-6s-onnx @ 49df9b6989cf2150840ea65b0bef77a2e471b678
# 只允许这个固定模型，不接收客户端提供的权重、外部数据文件或运行脚本。
SHA256 = "7ce55792e2231c93fbf92de95f5fd5b3a5e6c89f7db690dfd693e8f1dce56869"
SIZE_BYTES = 136428532
RATE = 44100
FRAMES = 343980
STEMS = 6
MAX_FRAMES = 30 * RATE + 4


# 固定图内的三个边界。网络及其权重不变，短时傅里叶变换放到 FFT 库计算。
# 只对经过上面 SHA-256 校验的导出版本应用。见 docs/astra.md 的离线比对。
MIX_FREQ = "/Slice_2_output_0"
OUT_FREQ = "/Reshape_4_output_0"
OUT_TIME = "/Add_4_output_0"
NFFT, HOP = 4096, 1024
N_FRAMES = (FRAMES + HOP - 1) // HOP
PAD = 3 * HOP // 2
WINDOW = np.hanning(NFFT + 1)[:-1].astype("f")


def _schema():
    # 只解析所需的 ONNX 字段。未声明的节点属性和张量由 protobuf 原样保留。
    from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

    file = descriptor_pb2.FileDescriptorProto(name="demucs.proto", syntax="proto3")

    def add(name, *fields):
        msg = file.message_type.add(name=name)
        for key, number, kind, many in fields:
            field = msg.field.add(name=key, number=number, label=3 if many else 1)
            if isinstance(kind, str):
                field.type = 11
                field.type_name = "." + kind
            else:
                field.type = kind

    add("Model", ("graph", 7, "Graph", False))
    add(
        "Graph",
        ("node", 1, "Node", True),
        ("input", 11, "Value", True),
        ("output", 12, "Value", True),
    )
    add(
        "Node",
        ("input", 1, 9, True),
        ("output", 2, 9, True),
        ("op_type", 4, 9, False),
        ("attribute", 5, "Attr", True),
    )
    add("Attr", ("name", 1, 9, False), ("i", 3, 3, False), ("type", 20, 5, False))
    add("Value", ("name", 1, 9, False), ("type", 2, "Type", False))
    add("Type", ("tensor", 1, "Tensor", False))
    add("Tensor", ("elem_type", 1, 5, False), ("shape", 2, "Shape", False))
    add("Shape", ("dim", 1, "Dim", True))
    add("Dim", ("value", 1, 3, False))
    pool = descriptor_pool.DescriptorPool()
    pool.Add(file)
    return message_factory.GetMessageClass(pool.FindMessageTypeByName("Model"))


def _network(weights: bytes) -> bytes:
    model = _schema().FromString(weights)
    graph = model.graph
    needed = {OUT_FREQ, OUT_TIME}
    retained = []
    for node in reversed(graph.node):
        if MIX_FREQ not in node.output and needed.intersection(node.output):
            retained.append(node)
            needed.update(node.input)
    if MIX_FREQ not in needed or len(retained) > 4000:
        raise ValueError("模型内部频谱接口不匹配")
    del graph.node[:]
    graph.node.extend(_tiled(reversed(retained)))

    def port(fields, name, dims):
        tensor = fields.add(name=name).type.tensor
        tensor.elem_type = 1
        for dim in dims:
            tensor.shape.dim.add(value=dim)

    del graph.output[:]
    port(graph.input, MIX_FREQ, (1, 2, 2, NFFT // 2, N_FRAMES))
    port(graph.output, OUT_FREQ, (1, 6, 2, 2, NFFT // 2, N_FRAMES))
    port(graph.output, OUT_TIME, (1, 6, 2, FRAMES))
    return model.SerializeToString()


def _encode(x: np.ndarray) -> np.ndarray:
    padded = np.pad(
        x, ((0, 0), (0, 0), (PAD, PAD + N_FRAMES * HOP - FRAMES)), mode="reflect"
    )
    # 模型去掉首末两帧和 Nyquist 频点。首个窗口正好从反射填充后的零点开始。
    view = np.lib.stride_tricks.sliding_window_view(padded, NFFT, axis=-1)[
        :, :, ::HOP, :
    ]
    z = fft.rfft(view * WINDOW, axis=-1, norm="ortho")[..., : NFFT // 2]
    return np.ascontiguousarray(
        z.view(np.float32).reshape(*z.shape, 2).transpose(0, 1, 4, 3, 2)
    )


def _decode(z: np.ndarray) -> np.ndarray:
    x = np.ascontiguousarray(z.transpose(0, 1, 2, 5, 4, 3)).view(np.complex64)[..., 0]
    y = fft.irfft(x, n=NFFT, axis=-1, norm="ortho") * WINDOW
    # 边界两侧各有两帧零频谱，分母仍包含这几帧的窗平方和。
    size = (N_FRAMES - 1) * HOP + NFFT
    samples = np.zeros((*y.shape[:-2], size), dtype="f")
    for k in range(4):
        chunk = y[..., k::4, :].reshape(*y.shape[:-2], -1)
        start = k * HOP
        samples[..., start : start + chunk.shape[-1]] += chunk
    return samples[..., PAD : PAD + FRAMES] * (2 / 3)


def _tiled(nodes, tiles=8):
    # 注意力分数的最大张量为 8 × 2688 × 2688。按查询位置分块，
    # 每次仍使用完整的键、值和 Softmax 归一化轴。
    queue = iter(nodes)
    changed = 0
    for node in queue:
        if node.op_type != "MatMul" or not node.output[0].endswith(
            ("self_attn/MatMul_1_output_0", "cross_attn/MatMul_3_output_0")
        ):
            yield node
            continue
        softmax = next(queue)
        value = next(queue)
        if (
            softmax.op_type != "Softmax"
            or value.op_type != "MatMul"
            or softmax.input[0] != node.output[0]
            or value.input[0] != softmax.output[0]
        ):
            raise ValueError("注意力结构不符")
        prefix = node.output[0]
        N = type(node)

        def combine(op, sources, results, N=N):
            n = N(op_type=op, input=sources, output=results)
            n.attribute.add(name="axis", type=2, i=1)
            return n

        q = [prefix + "/q" + str(i) for i in range(tiles)]
        out = [prefix + "/y" + str(i) for i in range(tiles)]
        yield combine("Split", [node.input[0]], q)
        for i in range(tiles):
            score = q[i] + "_scores"
            prob = q[i] + "_prob"
            yield N(op_type="MatMul", input=[q[i], node.input[1]], output=[score])
            yield N(op_type="Softmax", input=[score], output=[prob])
            yield N(op_type="MatMul", input=[prob, value.input[1]], output=[out[i]])
        yield combine("Concat", out, list(value.output))
        changed += 1
    if changed != 10:
        raise ValueError("注意力数量不符")


def _session(path: Path):
    if path.stat().st_size != SIZE_BYTES:
        raise ValueError("分离模型长度不符")
    weights = path.read_bytes()
    if hashlib.sha256(weights).hexdigest() != SHA256:
        raise ValueError("分离模型摘要不符")
    network = _network(weights)
    del weights

    import onnxruntime as ort

    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = min(4, os.cpu_count() or 1)
    options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    # 固定模型的半精度权重在折叠常量、预打包时会额外常驻多份。
    # 保留原图中的 Cast，按需转换，给解码和 Web 服务留出内存。
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    options.add_session_config_entry("session.disable_prepacking", "1")
    # 一次只运行少量窗口，避免为固定图保留多轮扩张的 CPU 内存池。
    options.enable_mem_pattern = False
    options.enable_cpu_mem_arena = False
    options.log_severity_level = 3
    return ort.InferenceSession(
        network, sess_options=options, providers=["CPUExecutionProvider"]
    )


def infer(session, samples: np.ndarray) -> np.ndarray:
    """固定窗模型使用等间距重叠加权，头尾不留静音，不在拼接点重复采样。"""
    n = len(samples)
    if (
        not 0 < n <= MAX_FRAMES
        or samples.shape != (n, 2)
        or not np.isfinite(samples).all()
    ):
        raise ValueError("选段 PCM 无效")
    peak = max(1.0, float(np.abs(samples).max()))
    extra = max(0, n - FRAMES)
    stride = FRAMES - RATE // 2
    intervals = (extra + stride - 1) // stride
    weights = np.zeros(n, dtype=np.float32)
    output = np.zeros((STEMS, n, 2), dtype=np.float32)
    for i in range(intervals + 1):
        start = round(extra * i / max(1, intervals))
        count = min(n, FRAMES)
        span = slice(start, start + count)
        window = np.zeros((1, 2, FRAMES), dtype=np.float32)
        pad = (FRAMES - count) // 2
        valid = slice(pad, pad + count)
        window[0, :, valid] = samples[span].T / peak
        freq, result = session.run(
            [OUT_FREQ, OUT_TIME], {"mix": window, MIX_FREQ: _encode(window)}
        )
        stems = _decode(freq) + result
        del freq, result
        if stems.shape != (1, STEMS, 2, FRAMES) or not np.isfinite(stems).all():
            raise ValueError("模型未输出有效音轨")
        weight = np.ones(count, dtype=np.float32)
        if intervals:
            fade = min(RATE, FRAMES - (extra + intervals - 1) // intervals)
            edge = np.sin(np.linspace(0, np.pi / 2, fade, dtype=np.float32)) ** 2
            if start:
                weight[:fade] = edge
            if start + count < n:
                weight[-fade:] = edge[::-1]
        output[:, span] += stems[0, :, :, valid].transpose(0, 2, 1) * weight[:, None]
        weights[span] += weight
        del stems
    output *= (peak / weights)[:, None]
    return output


def main() -> None:
    # 进程只接受原始数据。没有序列化对象、远程模型加载或文件输出。
    data = sys.stdin.buffer.read(MAX_FRAMES * 8 + 1)
    samples = np.frombuffer(data, dtype="<f4").reshape(-1, 2)
    if not len(samples):
        raise ValueError("声部试听需要有效录音")
    stems = infer(_session(Path(sys.argv[1])), samples)
    sys.stdout.buffer.write(stems.astype("<f4", copy=False).data)


if __name__ == "__main__":
    main()
