"""本机录音的派生结果索引。只保存有上限的摘要，原文件和鉴权仍由调用方检查。"""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Callable, Hashable
from concurrent.futures import Future
from dataclasses import dataclass
from pathlib import Path
from typing import Generic, TypeVar


@dataclass(frozen=True, slots=True, order=True)
class FileVersion:
    path: Path
    device: int
    inode: int
    size: int
    modified: int
    changed: int

    @classmethod
    def read(cls, path: str | Path) -> FileVersion:
        # 上游已经核对播放授权。一次 stat 跟随链接并标识实际文件，保留原路径，
        # 让 current() 也能识别同一符号链接在处理期间被改指到另一份录音。
        local = path if isinstance(path, Path) else Path(path)
        if not local.is_absolute():
            local = local.absolute()
        stat = local.stat()
        return cls(
            local,
            stat.st_dev,
            stat.st_ino,
            stat.st_size,
            stat.st_mtime_ns,
            stat.st_ctime_ns,
        )

    def current(self) -> bool:
        try:
            return self == self.read(self.path)
        except OSError:
            return False


T = TypeVar("T")


class MediaCache(Generic[T]):
    """同一读请求并发只算一次。锁不覆盖解码、等待或文件检查。"""

    def __init__(self, max_items: int, max_bytes: int, size: Callable[[T], int]):
        if max_items < 1 or max_bytes < 0:
            raise ValueError("无效的缓存上限")
        self._limit = max_items
        self._budget = max_bytes
        self._size = size
        self._bytes = 0
        self._ready: OrderedDict[Hashable, tuple[T, int]] = OrderedDict()
        self._loading: dict[Hashable, Future[T]] = {}
        self._lock = threading.Lock()

    def get(self, key: Hashable, compute: Callable[[], T]) -> T:
        with self._lock:
            hit = self._ready.get(key)
            if hit is not None:
                self._ready.move_to_end(key)
                return hit[0]
            pending = self._loading.get(key)
            if pending is None:
                ticket: Future[T] = Future()
                self._loading[key] = ticket
        if pending is not None:
            return pending.result()
        try:
            value = compute()
            size = self._size(value)
            if size <= self._budget:
                with self._lock:
                    while self._ready and (
                        len(self._ready) >= self._limit
                        or self._bytes + size > self._budget
                    ):
                        self._bytes -= self._ready.popitem(last=False)[1][1]
                    self._ready[key] = value, size
                    self._bytes += size
            ticket.set_result(value)
            return value
        except BaseException as exc:
            ticket.set_exception(exc)
            raise
        finally:
            with self._lock:
                self._loading.pop(key, None)

    def discard(self, key: Hashable) -> None:
        with self._lock:
            old = self._ready.pop(key, None)
            if old is not None:
                self._bytes -= old[1]

    def get_if_ready(self, key: Hashable) -> T | None:
        """只读已完成的结果。过期的播放链接不可隐式触发重新计算。"""
        with self._lock:
            hit = self._ready.get(key)
            if hit is None:
                return None
            self._ready.move_to_end(key)
            return hit[0]
