#!/usr/bin/env python3
"""SoftVoice 配套 sidecar worker（完整运行时，支持 10 种语音语言；Windows Vulkan / macOS Apple Silicon Metal）。

独立进程，只监听 127.0.0.1 的随机端口：
  GET  /health              健康检查（Host + Bearer token）
  POST /v1/audio/speech     单段 ≤60 字合成（zh/en/ja/ko/de/fr/es/it/ru/pt），返回裸 s16le / 24 kHz / mono PCM

用完整运行时加载完整 Q8 模型，支持内置音色与自建音色包（自建包的特征缓存写入
音色包目录的 features.json）；P2 起启用参考尾垫 / Flash Attention / 8 MiB 整句缓存 /
起播 gate 与开头静音裁剪，P3 起支持 10 种目标语言标记、按语言补句末标点、低于普通优先级
与校验回执缓存；音色包 language 元数据支持中/英/日（上游 0.5.8 校验只认 Chinese 时
由 worker 兼容加载，参考语言不参与推理）。macOS 上通过 ctypes.CDLL 加载运行时目录里的
libqwen.dylib（Metal 后端），并使用随包分发的 mac_compat/coopanion_soft_voice。

改编/参考自 Asryto 的 coopanion-soft-voice v0.5.8（MIT, Copyright (c) 2026
Asryto）与 Kpect10086 的 softvoice-stream（MIT）；上游许可证见仓库 LICENSES/ 与
THIRD_PARTY_NOTICES.md。
"""
from __future__ import annotations

import argparse
import ctypes as C
import hashlib
import hmac
import importlib
import json
import math
import os
import re
import signal
import socket
import sys
import subprocess
import threading
import time
import traceback
from pathlib import Path

from collections import OrderedDict

import numpy as np

IS_DARWIN = sys.platform == "darwin"
SR = 24000
MAX_BODY = 16 * 1024
MAX_CHARS = 60
MAX_NEW_TOKENS = 360
HOP = 1920  # 与上游 NativeEngine 的生成上限单位一致（MAX_NEW_TOKENS * 1920 samples）
# 10 种目标语音语言（对齐上游 0.5.9 languages.py 的原生语言名，同一固定参考音色可读）
LANG_MAP = {
    "zh": "Chinese",
    "en": "English",
    "ja": "Japanese",
    "ko": "Korean",
    "de": "German",
    "fr": "French",
    "es": "Spanish",
    "it": "Italian",
    "ru": "Russian",
    "pt": "Portuguese",
}
VOICE_KEY_BUILTIN = "builtin"
VOICE_NAME_BUILTIN = "soft-child-design-2"
RETRY_SEEDS = (21, 22, 23, 29, 56, 77)
STREAM_SEED = 23
BUFFER_RETRY_CHARS = 16


class SoftvoiceGenerationTruncated(RuntimeError):
    """生成到动态上限仍未收尾（固定 seed 偶发退化成长串）；可由 worker 换 seed 重试。"""


def max_new_tokens_for_text(text: str) -> int:
    """按字数给单句一个宽松的生成长度上限，避免短句退化时跑满 360 帧。"""
    chars = max(1, len(text))
    seconds = max(3.5, min(28.8, chars * 0.45 + 2.0))
    return max(24, min(MAX_NEW_TOKENS, int(math.ceil(seconds * SR / HOP))))


def pcm16(samples: np.ndarray) -> bytes:
    """float32 [-1,1] -> 小端 s16le，与上游/softvoice-stream 的转换一致。"""
    return (np.clip(samples, -1, 0.99996) * 32768).astype("<i2").tobytes()


def quiet_prefix(x: np.ndarray, pre_roll: int) -> int:
    """首个超过 -66 dBFS 的样本位置往前保留 pre_roll 个样本。"""
    first = np.flatnonzero(np.abs(x) > 0.0005)
    return max(0, int(first[0]) - max(0, int(pre_roll))) if first.size else 0


class Gate:
    """起播 gate 与开头静音裁剪：移植自 softvoice-stream buffer.py（MIT）。"""

    def __init__(self, send, stable=False, recent=0.0, timer=None, pre_roll=8 * 24):
        self.send = send
        self.stable = stable
        self.buf = []
        self.last = None
        self.skip = 0
        self.started = False
        self.max_peak_removed = 0.0
        self.recent = recent
        self.timer = timer
        self.pending = None
        self.schedule = "immediate"
        self.failure = None
        self.pre_roll = max(0, int(pre_roll))
        self.mutex = threading.Lock()

    def _emit(self, y, cut):
        self.skip = cut
        if cut:
            self.max_peak_removed = float(np.max(np.abs(y[:cut])))
        self.started = True
        self.buf.clear()
        self.send(y[cut:])

    def _cancel_pending(self):
        if self.pending is not None:
            self.pending.cancel()
            self.pending = None

    def abort(self):
        with self.mutex:
            self._cancel_pending()

    def push(self, x, stamp=None, done=False):
        with self.mutex:
            if self.pending is not None:
                self.schedule = "completed" if done else "refill"
            self._cancel_pending()
            if self.failure:
                raise self.failure
            self._push(x, stamp, done)

    def _push(self, x, stamp, done):
        if self.started:
            if len(x):
                self.send(x)
            return
        if len(x):
            stamp = time.perf_counter() if stamp is None else stamp
            self.buf.append(x)
            gap = stamp - self.last if self.last is not None else 0.0
            self.last = stamp
        if not self.buf:
            return
        count = len(self.buf)
        if not done and count < 2:
            return
        y = np.concatenate(self.buf)
        if not done:
            if not np.any(np.abs(y) > 0.002) and len(y) < int(1.5 * SR):
                return
            # 与 softvoice-stream 一致的保守余量；stable 再加一档。
            mult = 2 if count < 4 else 1
            reserve = max(0.099, gap * mult + 0.043)
            if count == 2:
                reserve = max(reserve, self.recent + 0.016)
                if gap > 0.036:
                    reserve = max(reserve, 2 * gap + 0.054)
            if self.stable:
                reserve = max(0.275, reserve + 0.085)
            need = math.ceil(reserve * SR)
            if len(y) < need:
                return
        else:
            need = 0
        lead = quiet_prefix(y, self.pre_roll)
        cut = min(lead, len(y) - need)
        extra = lead - cut
        if self.timer and not done and count == 2 and extra >= 0.055 * SR:
            pad = min(4 * 24, self.pre_roll)

            def release():
                with self.mutex:
                    if self.pending is not alarm:
                        return
                    self.pending = None
                    self.schedule = "deadline"
                    try:
                        self._emit(y, lead - pad)
                    except BaseException as exc:  # noqa: BLE001
                        self.failure = exc

            alarm = self.timer((extra - pad) / SR, release)
            self.pending = alarm
            alarm.daemon = True
            alarm.start()
            return
        self._emit(y, cut)

    def flush(self):
        self.push([], done=True)


class SimplePCMCache:
    """与 softvoice-stream PCMCache 等价的进程内 8 MiB LRU（按字节计）。"""

    def __init__(self, maximum=8 * 1024**2):
        self.maximum = int(maximum)
        self.entries: OrderedDict = OrderedDict()
        self.bytes = 0

    def get(self, key):
        blocks = self.entries.get(key)
        if blocks is None:
            return None
        self.entries.move_to_end(key)
        return blocks

    def put(self, key, blocks):
        blocks = tuple(np.asarray(block, dtype=np.float32) for block in blocks)
        size = sum(int(block.nbytes) for block in blocks)
        if not size or size > self.maximum:
            return
        old = self.entries.pop(key, ())
        self.bytes -= sum(int(block.nbytes) for block in old)
        while self.entries and self.bytes + size > self.maximum:
            _, removed = self.entries.popitem(last=False)
            self.bytes -= sum(int(block.nbytes) for block in removed)
        for block in blocks:
            block.setflags(write=False)
        self.entries[key] = blocks
        self.bytes += size

    def clear(self):
        self.entries.clear()
        self.bytes = 0


def validate_input(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("input 必须是字符串")
    text = value.strip()
    if not (1 <= len(text) <= MAX_CHARS) or "\0" in text:
        raise ValueError("input 必须是一段 1–60 个字符的单个片段")
    if not any(ch.isalnum() for ch in text):
        raise ValueError("input 没有可念的文字")
    return text


def complete_native_piece(text: str, language: str = "zh") -> str:
    """按语言补齐句末标点（对齐上游 0.5.9 speech_text.complete_native_piece）。

    固定参考模型在文本耗尽后可能继续生成：
    - 中文/日文保持既有规则：只处理含拉丁字母的片段，悬空逗号/冒号/分号补「。」，
      已完成的句子与纯中文片段逐字节不变（不改变已有日语判定与断句结果）；
    - 其余空格分词语言统一用「.」补齐，并处理收尾引号/括号（如 `He said "hi,"`）。
    """
    code = str(language or "zh").strip().lower()
    if code in ("zh", "ja", "chinese", "japanese"):
        if not re.search(r"[A-Za-z]", text):
            return text
        value = text.rstrip()
        if not value:
            return value
        if value[-1] in "，,：:；;":
            return value[:-1] + "。"
        if value[-1] not in "。！？!?.…—":
            return value + "。"
        return value
    value = text.rstrip()
    if not value:
        return value
    closing = "，,：:；;"
    stop = "。！？!?.…—"
    core = value.rstrip("\"')]}」』”’»")
    end = core[-1] if core else value[-1]
    if end in closing:
        if core:
            return core[:-1] + "." + value[len(core):]
        return value[:-1] + "."
    if end not in stop:
        return value + "."
    return value


def lower_process_priority() -> None:
    """与桌宠/游戏共享 CPU 时把 worker 降到普通以下优先级（移植自 softvoice-stream）。"""
    if os.name != "nt":
        # macOS/Linux：nice 5（尽力而为，失败不影响启动）
        try:
            if hasattr(os, "setpriority") and hasattr(os, "PRIO_PROCESS"):
                os.setpriority(os.PRIO_PROCESS, 0, 5)
            elif hasattr(os, "nice"):
                os.nice(5)
        except (OSError, AttributeError):
            pass
        return
    try:
        kernel = C.windll.kernel32
        kernel.GetCurrentProcess.restype = C.c_void_p
        kernel.SetPriorityClass.argtypes = [C.c_void_p, C.c_ulong]
        kernel.SetPriorityClass(kernel.GetCurrentProcess(), 0x4000)  # BELOW_NORMAL_PRIORITY_CLASS
    except Exception:  # noqa: BLE001
        pass


def quiet_native_logs() -> None:
    """原生 loader 会往 stderr 打很多逐帧日志；把 fd2 引到 null，保留 Python stderr。"""
    if sys.stderr is None or not hasattr(sys.stderr, "fileno"):
        return
    try:
        saved = os.dup(sys.stderr.fileno())
        with open(os.devnull, "w") as stream:
            os.dup2(stream.fileno(), sys.stderr.fileno())
        sys.stderr = os.fdopen(saved, "w", encoding="utf-8", errors="replace", buffering=1)
    except (OSError, ValueError):
        pass


def _runtime_python_paths(runtime: Path) -> list[Path]:
    paths = [
        runtime / "src",
        runtime / "python" / "Lib" / "site-packages",
        runtime / "runtime" / "Lib" / "site-packages",
        runtime / "runtime" / "python" / "Lib" / "site-packages",
        runtime / ".runtime-native" / "venv" / "Lib" / "site-packages",
        runtime / "venv" / "Lib" / "site-packages",
        runtime / ".venv" / "Lib" / "site-packages",
    ]
    # macOS/Linux venv layout: <env>/lib/python3.X/site-packages
    for base in (
        runtime,
        runtime / "runtime",
        runtime / "python",
        runtime / "venv",
        runtime / ".venv",
        runtime / ".runtime-native" / "venv",
    ):
        try:
            paths.extend(sorted(base.glob("lib/python*/site-packages")))
        except OSError:
            pass
    return paths


def _import_runtime_package(runtime: Path):
    """从完整运行时的 Python 环境导入上游包；兼容 -I 隔离模式与便携 Python。

    macOS 上运行时由用户自备（libqwen.dylib + 模型 + Python 环境），没有上游的 Windows 版
    coopanion_soft_voice；改用随 worker 分发的 mac_compat 包（同一套 ABI/校验/音色包逻辑）。
    """
    for path in reversed(_runtime_python_paths(runtime)):
        if path.is_dir() and str(path) not in sys.path:
            sys.path.insert(0, str(path))
    if IS_DARWIN:
        compat = Path(__file__).resolve().parent / "mac_compat"
        if compat.is_dir() and str(compat) not in sys.path:
            sys.path.insert(0, str(compat))
    try:
        pkg = importlib.import_module("coopanion_soft_voice")
        native_engine = importlib.import_module("coopanion_soft_voice.native_engine")
        native_abi = importlib.import_module("coopanion_soft_voice.native_abi")
        config = importlib.import_module("coopanion_soft_voice.config")
        reference_cache = importlib.import_module("coopanion_soft_voice.reference_cache")
        voice_pack = importlib.import_module("coopanion_soft_voice.voice_pack")
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"完整运行时的 Python 环境无法导入 coopanion_soft_voice：{exc}") from exc
    return pkg, native_engine, native_abi, config, reference_cache, voice_pack


def _load_voice_pack_compat(voice_pack_module, folder: Path):
    """加载音色包；兼容上游 0.5.8 的 language == 'Chinese' 限制（参考语言不参与推理）。"""
    try:
        return voice_pack_module.load(folder)
    except ValueError as original:
        try:
            raw = json.loads((folder / "voice.json").read_text(encoding="utf-8"))
        except Exception:
            raise original
        language = raw.get("language") if isinstance(raw, dict) else None
        if language not in ("Chinese", "English", "Japanese"):
            raise original
        # 用 Chinese 过一遍上游其余校验（格式、ID、文本、SHA256、WAV），再把真实语言放回 manifest。
        manifest = voice_pack_module.validate(dict(raw, language="Chinese"), (folder / "reference.wav").read_bytes())
        manifest["language"] = language
        return folder / "reference.wav", manifest


def _decode(value: bytes | None, fallback: str = "native engine error") -> str:
    if not value:
        return fallback
    try:
        return value.decode("utf-8", errors="replace")
    except Exception:
        return fallback


class SoftvoiceEngine:
    """一次加载一个模型上下文；一个 HTTP 请求只做一段 ≤60 字的 render。"""

    def __init__(self, runtime: Path, voice_pack_dir: str = "", device: str = "", *,
                 ref_pad_frames: int = 0, flash_attention: bool = False,
                 verify_cache_dir: str = "", emotions_manifest: str = ""):
        self.runtime = runtime.resolve()
        self.voice_pack_dir = Path(voice_pack_dir).resolve() if voice_pack_dir else None
        self.requested_device = (device or "").strip() or None
        self.devices: list[dict] = []
        self.device_name = ""
        self.device_type = None
        self.verify_cache_dir = Path(verify_cache_dir).resolve() if verify_cache_dir else None
        self.emotions_manifest = Path(emotions_manifest).resolve() if emotions_manifest else None
        self._voice_states: dict[str, dict] = {}
        self._emotions_info: list[dict] = []
        self.ref_pad_frames = max(0, min(16, int(ref_pad_frames)))
        self.flash_attention = bool(flash_attention)
        self.applied_pad = 0
        self.raw_frames: int | None = None
        self.voice_info = {
            "key": self.voice_pack_dir.name if self.voice_pack_dir else VOICE_KEY_BUILTIN,
            "name": None,
            "sha256": None,
            "frames": None,
        }
        self.reference_text = ""
        self.reference_path: Path | None = None
        self.config: dict = {}
        self.speech_only = False
        self.device_name = None
        self.device_type = None
        self.dll = None
        self.ctx = None
        self.init = None
        self.voice = None
        self._python_arrays = None
        self._voice_from_dll = False
        self._dll_dirs = []
        self._ready = False
        self._warm_ms: float | None = None
        self._engine_version = None
        self._pkg = None
        self._abi = None
        self._refcache = None
        self._native_engine = None
        self._reference_cache = None
        self._voice_pack_module = None

    # ------------------------------------------------------------ 启动加载

    def _choose_device(self, native_engine, raw_config: dict) -> dict:
        devices = native_engine.vulkan_devices()
        self.devices = list(devices)
        if not devices:
            raise RuntimeError("没有检测到可用的推理设备（Windows 需 Vulkan 显卡，macOS 需 Apple Silicon Metal）")
        if self.requested_device:
            matches = [d for d in devices if d.get("name") == self.requested_device]
            if len(matches) == 1:
                return matches[0]
            names = "、".join(str(d.get("name")) for d in devices)
            if not matches:
                raise RuntimeError(f"找不到指定的推理设备：{self.requested_device}；检测到：{names}")
            raise RuntimeError(f"推理设备名不唯一：{self.requested_device}；检测到：{names}")
        want = raw_config.get("deviceName")
        if isinstance(want, str) and want:
            matches = [d for d in devices if d.get("name") == want]
            if len(matches) == 1:
                return matches[0]
            if raw_config.get("deviceSelectedExplicitly") is True:
                raise RuntimeError(f"运行时配置选择的推理设备不可用：{want}")
        integrated = [d for d in devices if d.get("kind") == "integrated"]
        pool = integrated or devices
        return pool[0]

    def _available_memory_bytes(self) -> float | None:
        """当前系统可用内存（字节）；读不到返回 None（不阻塞加载）。"""
        if os.name == "nt":
            class MemoryStatus(C.Structure):
                _fields_ = [("length", C.c_uint32), ("load", C.c_uint32)] + [
                    (name, C.c_uint64) for name in (
                        "total", "available", "pageTotal", "pageAvailable",
                        "virtualTotal", "virtualAvailable", "extended",
                    )
                ]
            status = MemoryStatus()
            status.length = C.sizeof(status)
            try:
                if bool(C.windll.kernel32.GlobalMemoryStatusEx(C.byref(status))):
                    return float(status.available)
            except Exception:
                return None
            return None
        if IS_DARWIN:
            try:
                out = subprocess.run(
                    ["/usr/bin/vm_stat"], capture_output=True, text=True, timeout=5, check=True,
                ).stdout
                page_match = re.search(r"page size of (\d+) bytes", out)
                page = int(page_match.group(1)) if page_match else 4096
                pages = 0
                for label in ("Pages free", "Pages inactive", "Pages speculative"):
                    match = re.search(rf"{label}:\s+(\d+)\.", out)
                    if match:
                        pages += int(match.group(1))
                return float(pages * page) if pages else None
            except Exception:
                return None
        try:
            for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
                if line.startswith("MemAvailable:"):
                    return float(int(line.split()[1]) * 1024)
        except Exception:
            return None
        return None

    def _check_memory(self, native_engine, config: dict) -> float:
        try:
            from coopanion_soft_voice.memory_policy import loading_requirement
            minimum = float(loading_requirement(config))
        except Exception:
            minimum = 4.0
        available = self._available_memory_bytes()
        if available is None:
            # 读不到系统内存时不阻塞加载；原生层仍会自行检查。
            print("[softvoice] 无法读取系统可用内存，跳过内存门槛检查", file=sys.stderr, flush=True)
            return minimum
        available_gib = available / (1024 ** 3)
        if available_gib < minimum:
            raise RuntimeError(
                f"SoftVoice 加载前需要至少 {minimum:g} GiB 可用系统内存（当前约 {available_gib:.2f} GiB）；请释放内存后重试"
            )
        return minimum

    def _configure_runtime(self, native_engine, config: dict, device: dict) -> None:
        if not IS_DARWIN:
            try:
                native_engine.configure_vulkan(config)
            except Exception:
                pass
            os.environ["GGML_BACKEND"] = "Vulkan0"
            os.environ["GGML_VK_VISIBLE_DEVICES"] = str(config.get("deviceIndex", device.get("index", 0)))
        else:
            # Metal：不强制 GGML_BACKEND（设备名随 ggml 版本/平台变化），清掉可能残留的 Vulkan 变量，
            # 让 ggml_backend_init_best() 自动选 Metal（GPU 优先于 CPU）。
            os.environ.pop("GGML_BACKEND", None)
            os.environ.pop("GGML_VK_VISIBLE_DEVICES", None)
        os.environ["QWEN_CPU_THREADS"] = "4"
        os.environ["QWEN_TTS_KV_CONTEXT"] = str(config.get("kvContext", 4096))
        if config.get("compactGraphs"):
            os.environ["QWEN_TTS_COMPACT_GRAPHS"] = "1"
        else:
            os.environ.pop("QWEN_TTS_COMPACT_GRAPHS", None)
        if config.get("streamTextEmbedding"):
            os.environ["QWEN_TTS_STREAM_TEXT_EMBEDDING"] = "1"
        else:
            os.environ.pop("QWEN_TTS_STREAM_TEXT_EMBEDDING", None)
        if config.get("adaptiveKv"):
            os.environ["QWEN_TTS_ADAPTIVE_KV"] = "1"
        else:
            os.environ.pop("QWEN_TTS_ADAPTIVE_KV", None)
        if not IS_DARWIN and device.get("vendorId") == 0x10DE:
            os.environ.setdefault("GGML_VK_MAX_NODES_PER_SUBMIT", "36")
        lower_process_priority()

    def _settings_with_verify_cache(self, native_engine, runtime: Path, *, device_name=None):
        """校验回执缓存存到插件数据目录（不写只读运行时目录），重启免重算大文件哈希。"""
        if not self.verify_cache_dir:
            return native_engine.settings(runtime, device_name=device_name)
        try:
            integrity = importlib.import_module("coopanion_soft_voice.integrity_cache")
            original = integrity.verify
        except Exception:  # noqa: BLE001
            return native_engine.settings(runtime, device_name=device_name)
        cache_dir = self.verify_cache_dir
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
        except OSError:
            return native_engine.settings(runtime, device_name=device_name)

        def cached_verify(path, expected, _cache=None):
            return original(path, expected, cache_dir)

        integrity.verify = cached_verify
        try:
            return native_engine.settings(runtime, device_name=device_name)
        finally:
            integrity.verify = original

    def _load_library(self, native_engine, abi, config: dict):
        dll_path = Path(config.get("dylib") or config["dll"])
        dirs = [dll_path.parent]
        for folder in config.get("dllDirectories", []) or []:
            p = Path(folder)
            if not p.is_absolute():
                p = (self.runtime / p)
            dirs.append(p)
        if hasattr(os, "add_dll_directory"):
            for folder in dirs:
                try:
                    self._dll_dirs.append(os.add_dll_directory(str(folder)))
                except OSError:
                    pass
        dll = C.CDLL(str(dll_path))
        F32, I32 = abi.F32, abi.I32
        types = {
            "qt_version": ([], C.c_char_p),
            "qt_last_error": ([], C.c_char_p),
            "qt_init_default_params": ([C.POINTER(abi.Init)], None),
            "qt_init": ([C.POINTER(abi.Init)], C.c_void_p),
            "qt_free": ([C.c_void_p], None),
            "qt_tts_default_params": ([C.POINTER(abi.Params)], None),
            "qt_extract_voice_ref": ([C.c_void_p, F32, C.c_int, C.POINTER(abi.Voice)], C.c_int),
            "qt_voice_ref_free": ([C.POINTER(abi.Voice)], None),
            "qt_synthesize": ([C.c_void_p, C.POINTER(abi.Params), C.POINTER(abi.Audio)], C.c_int),
            "qt_audio_free": ([C.POINTER(abi.Audio)], None),
        }
        for name, (args, result) in types.items():
            fn = getattr(dll, name)
            fn.argtypes = args
            fn.restype = result
        version = _decode(dll.qt_version(), "unknown")
        self._engine_version = version
        if config.get("adaptiveKv"):
            try:
                from coopanion_soft_voice.native_capabilities import require_adaptive_kv
                require_adaptive_kv(dll)
            except ImportError:
                pass
        if config.get("streamTextEmbedding"):
            try:
                from coopanion_soft_voice.native_capabilities import require_text_stream
                require_text_stream(dll)
            except ImportError:
                pass
        init = abi.Init()
        dll.qt_init_default_params(C.byref(init))
        if init.abi_version != 5:
            raise RuntimeError(f"不支持的 qwentts ABI 版本：{init.abi_version}（需要 ABI 5）")
        init.talker_path = str(Path(config["model"])).encode("utf-8")
        init.codec_path = str(Path(config["codec"])).encode("utf-8")
        init.max_batch = 1
        init.use_fa = self.flash_attention
        return dll, init

    def _last_error(self) -> str:
        if not self.dll:
            return "原生引擎未加载"
        return _decode(self.dll.qt_last_error(), "原生引擎错误")

    def _load_voice_pack(self, voice_pack_module) -> None:
        if not self.voice_pack_dir:
            return
        audio, manifest = _load_voice_pack_compat(voice_pack_module, self.voice_pack_dir)
        self.reference_path = Path(audio)
        self.reference_text = str(manifest["referenceText"])
        self.voice_info.update({
            "key": self.voice_pack_dir.name,
            "name": str(manifest.get("name", "")),
            "sha256": str(manifest.get("sha256", "")),
        })

    def _extract_features(self, abi, soundfile_module, wav_path: Path | None = None):
        dll, ctx = self.dll, self.ctx
        source = Path(wav_path) if wav_path is not None else self.reference_path
        try:
            ref, rate = soundfile_module.read(str(source), dtype="float32")
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"无法读取参考音频：{exc}") from exc
        if int(rate) != SR or getattr(ref, "ndim", 1) != 1:
            raise RuntimeError("参考音频必须为 24 kHz 单声道")
        voice = abi.Voice()
        ret = dll.qt_extract_voice_ref(ctx, ref.ctypes.data_as(abi.F32), int(len(ref)), C.byref(voice))
        if ret:
            raise RuntimeError(f"提取参考音色特征失败：{self._last_error()}")
        if not voice.ref_spk_emb or voice.ref_spk_dim != 1024 or not voice.ref_codes or voice.ref_T < 1:
            raise RuntimeError("提取到的参考音色特征无效")
        frames = int(voice.ref_T)
        embedding = [float(voice.ref_spk_emb[i]) for i in range(voice.ref_spk_dim)]
        codes = [int(voice.ref_codes[i]) for i in range(16 * frames)]
        try:
            dll.qt_voice_ref_free(C.byref(voice))
        except Exception:  # noqa: BLE001
            pass
        # 提取后释放编码器临时资源：重建上下文，后续统一从 Python 数组（含尾垫）构建参考。
        dll.qt_free(ctx)
        self.ctx = None
        self.ctx = dll.qt_init(C.byref(self.init))
        if not self.ctx:
            raise RuntimeError(f"重建原生推理上下文失败：{self._last_error()}")
        self.voice = None
        self._voice_from_dll = False
        self._python_arrays = None
        return embedding, codes, frames

    def _build_voice_from_features(self, abi, embedding, codes, frames):
        emb = (C.c_float * len(embedding))(*embedding)
        codes_arr = (C.c_int32 * len(codes))(*codes)
        self._python_arrays = (emb, codes_arr)
        self.voice = abi.Voice(emb, len(embedding), codes_arr, int(frames), 16)
        self._voice_from_dll = False
        return self.voice

    def resolve_emotion(self, emotion: str | None) -> str:
        key = (emotion or "").strip()
        return key if key in self._voice_states and key else ""

    def _apply_ref_pad(self, codes: list[int], frames: int) -> tuple[list[int], int, int]:
        """参考 codes 尾部按最后一帧重复 padFrames 帧（mode='edge'），总帧数上限 187。"""
        requested = self.ref_pad_frames
        max_total = 187
        pad = min(requested, max(0, max_total - frames))
        if requested > 0 and pad < requested:
            print(f"[softvoice] 参考帧数 {frames}，尾垫从 {requested} 帧降为 {pad} 帧（上限 {max_total} 帧）", file=sys.stderr, flush=True)
        if pad <= 0:
            return codes, frames, 0
        arr = np.asarray(codes, dtype=np.int32).reshape(16, frames)
        padded = np.pad(arr, ((0, 0), (0, pad)), mode="edge")
        return padded.reshape(-1).tolist(), frames + pad, pad

    def _load_emotion_manifest(self) -> list[dict]:
        if not self.emotions_manifest or not self.emotions_manifest.is_file():
            return []
        try:
            doc = json.loads(self.emotions_manifest.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"情绪参考清单无法读取：{exc}") from exc
        items = doc.get("emotions") if isinstance(doc, dict) else None
        if not isinstance(items, list):
            raise RuntimeError("情绪参考清单格式不正确")
        out: list[dict] = []
        seen: set[str] = set()
        for raw in items:
            if not isinstance(raw, dict):
                continue
            eid = str(raw.get("id") or "").strip()
            if not eid or eid in seen:
                continue
            seen.add(eid)
            name = str(raw.get("name") or eid)
            text = str(raw.get("text") or "").strip()
            wav = raw.get("wav")
            if not isinstance(wav, str) or not wav.strip():
                raise RuntimeError(f"情绪「{name}」缺少参考音频")
            if not text:
                raise RuntimeError(f"情绪「{name}」缺少台本")
            path = Path(wav)
            if not path.is_file():
                raise RuntimeError(f"情绪「{name}」的参考音频不见了：{path}")
            out.append({"id": eid, "name": name, "wav": path, "text": text})
        return out

    def _prepare_voice_features(self, native_engine, abi, config, reference_cache, voice_pack_module) -> None:
        def soundfile_module():
            try:
                return importlib.import_module("soundfile")
            except Exception as exc:  # noqa: BLE001
                raise RuntimeError(f"运行时缺少 soundfile，无法提取音色特征：{exc}") from exc

        if self.voice_pack_dir:
            self.voice_pack_dir.mkdir(parents=True, exist_ok=True)
            self._load_voice_pack(voice_pack_module)
            features_path = self.voice_pack_dir / "features.json"
            features = None
            if features_path.is_file():
                features = reference_cache.read(features_path)
                if features is None:
                    try:
                        features_path.unlink()
                    except OSError:
                        pass
            if features is None:
                embedding, codes, frames = self._extract_features(abi, soundfile_module())
                try:
                    reference_cache.write(features_path, embedding, codes, frames)
                except (OSError, ValueError):
                    # 缓存写不进去不影响合成；下次启动重新提取。
                    pass
            else:
                embedding, codes, frames = features
        else:
            self.reference_path = Path(native_engine.reference())
            self.reference_text = str(native_engine.REFERENCE_TEXT)
            try:
                self.voice_info["sha256"] = hashlib.sha256(self.reference_path.read_bytes()).hexdigest()
            except OSError:
                pass
            self.voice_info["name"] = VOICE_NAME_BUILTIN
            # 内置音色只读复用运行时现有缓存（若有），不往运行时目录写任何文件。
            features = None
            if config.get("speechOnly"):
                # 便携运行时已裁掉音色编码器，只能读取随包的固定音色特征。
                feature_path = self.runtime / "voice-features.json"
                if feature_path.is_file():
                    features = reference_cache.read(feature_path)
                if features is None:
                    raise RuntimeError("便携运行时缺少内置音色特征文件 voice-features.json；请重新安装便携运行时或改用完整运行时")
            else:
                try:
                    cache = reference_cache.cache_path(self.runtime, config, self.reference_path)
                    features = reference_cache.read(cache)
                except Exception:
                    features = None
                if features is None:
                    embedding, codes, frames = self._extract_features(abi, soundfile_module())
            if features is not None:
                embedding, codes, frames = features

        emotion_items = self._load_emotion_manifest()
        if config.get("speechOnly") and emotion_items:
            raise RuntimeError("便携运行时（speechOnly）不能加载情绪参考；请改用完整运行时，或移除该音色的情绪参考")
        emotion_features: list[tuple[str, str, str, list[float], list[int], int]] = []
        for item in emotion_items:
            wav_path: Path = item["wav"]
            cache_path = wav_path.with_name(wav_path.stem + ".features.json")
            features = None
            if cache_path.is_file():
                features = reference_cache.read(cache_path)
            if features is None:
                try:
                    e_embedding, e_codes, e_frames = self._extract_features(abi, soundfile_module(), wav_path)
                except Exception as exc:  # noqa: BLE001
                    raise RuntimeError(f"提取情绪「{item['name']}」的参考特征失败：{exc}") from exc
                try:
                    reference_cache.write(cache_path, e_embedding, e_codes, e_frames)
                except (OSError, ValueError):
                    pass
            else:
                e_embedding, e_codes, e_frames = features
            emotion_features.append((item["id"], item["name"], item["text"], e_embedding, e_codes, int(e_frames)))

        self._voice_states = {}
        self._emotions_info = []

        def build_state(voice_id: str, text: str, emb_values, code_values, frame_count: int) -> dict:
            raw_frames = int(frame_count)
            padded_codes, padded_frames, applied = self._apply_ref_pad(list(code_values), raw_frames)
            voice = self._build_voice_from_features(abi, emb_values, padded_codes, padded_frames)
            if voice is None or not voice.ref_spk_emb or voice.ref_spk_dim != 1024 or not voice.ref_codes:
                raise RuntimeError(f"参考特征无效：{voice_id or 'base'}")
            state = {
                "voice": voice,
                "arrays": self._python_arrays,
                "text": text,
                "raw_frames": raw_frames,
                "pad": applied,
            }
            self._voice_states[voice_id] = state
            return state

        base_state = build_state("", self.reference_text, embedding, codes, int(frames))
        self.voice = base_state["voice"]
        self._python_arrays = base_state["arrays"]
        self._voice_from_dll = False
        self.raw_frames = base_state["raw_frames"]
        self.applied_pad = base_state["pad"]
        self.voice_info["frames"] = int(self.voice.ref_T)
        print(f"[softvoice] 参考帧 {self.raw_frames} -> {int(self.voice.ref_T)}（尾垫 {self.applied_pad}），Flash Attention={'on' if self.flash_attention else 'off'}", file=sys.stderr, flush=True)
        for eid, name, text, e_emb, e_codes, e_frames in emotion_features:
            state = build_state(eid, text, e_emb, e_codes, e_frames)
            self._emotions_info.append({"id": eid, "name": name, "frames": int(state["voice"].ref_T)})
        if emotion_features:
            print(f"[softvoice] 已加载 {len(emotion_features)} 条情绪参考：{'、'.join(str(x['name']) for x in self._emotions_info)}", file=sys.stderr, flush=True)

    def switch_voice(self, voice_pack_dir: str = "", emotions_manifest: str = "") -> dict:
        """热切换基础参考与情绪清单（不重启 worker）；失败时恢复原状态。"""
        if not self._ready or not self.ctx or not self._voice_states:
            raise RuntimeError("SoftVoice 引擎尚未就绪")
        if self.speech_only:
            raise RuntimeError("这是固定音色的便携运行时（speechOnly），不能切换参考音色")
        if not self._native_engine or not self._reference_cache or not self._voice_pack_module:
            raise RuntimeError("原生引擎模块尚未初始化")
        raw_dir = (voice_pack_dir or "").strip()
        new_pack = Path(raw_dir).resolve() if raw_dir else None
        if new_pack is not None and not new_pack.is_dir():
            raise RuntimeError(f"音色包目录不存在：{new_pack}")
        raw_manifest = (emotions_manifest or "").strip()
        new_manifest = Path(raw_manifest).resolve() if raw_manifest else None

        old = {
            "voice_pack_dir": self.voice_pack_dir,
            "emotions_manifest": self.emotions_manifest,
            "voice_info": dict(self.voice_info),
            "voice_states": dict(self._voice_states),
            "emotions_info": list(self._emotions_info),
            "reference_text": self.reference_text,
            "reference_path": self.reference_path,
            "voice": self.voice,
            "python_arrays": self._python_arrays,
            "voice_from_dll": self._voice_from_dll,
            "raw_frames": self.raw_frames,
            "applied_pad": self.applied_pad,
        }
        old_ctx = self.ctx
        try:
            self.voice_pack_dir = new_pack
            self.emotions_manifest = new_manifest
            self.voice_info = {
                "key": new_pack.name if new_pack is not None else VOICE_KEY_BUILTIN,
                "name": None,
                "sha256": None,
                "frames": None,
            }
            self.reference_text = ""
            self.reference_path = None
            self._voice_states = {}
            self._emotions_info = []
            self.voice = None
            self._python_arrays = None
            self._voice_from_dll = False
            self._prepare_voice_features(
                self._native_engine, self._abi, self.config, self._reference_cache, self._voice_pack_module,
            )
            if self.ctx is not old_ctx:
                # 首次提取未缓存的特征会重建原生上下文；补一次短预热，失败不阻塞切换。
                try:
                    self.warm()
                except Exception as exc:  # noqa: BLE001
                    print(f"[softvoice] 切换后预热失败（不影响使用）：{exc}", file=sys.stderr, flush=True)
            print(
                f"[softvoice] 已热切换参考音色：{self.voice_info.get('key')}（{len(self._emotions_info)} 条情绪）",
                file=sys.stderr, flush=True,
            )
            return self.health_voice()
        except Exception:
            self.voice_pack_dir = old["voice_pack_dir"]
            self.emotions_manifest = old["emotions_manifest"]
            self.voice_info = old["voice_info"]
            self._voice_states = old["voice_states"]
            self._emotions_info = old["emotions_info"]
            self.reference_text = old["reference_text"]
            self.reference_path = old["reference_path"]
            self.voice = old["voice"]
            self._python_arrays = old["python_arrays"]
            self._voice_from_dll = old["voice_from_dll"]
            self.raw_frames = old["raw_frames"]
            self.applied_pad = old["applied_pad"]
            if not self.ctx and self.dll:
                try:
                    self.ctx = self.dll.qt_init(C.byref(self.init))
                except Exception:
                    self._ready = False
            raise

    def load(self, on_stage=None) -> None:
        stage = on_stage or (lambda phase, detail: None)
        runtime = self.runtime
        config_path = runtime / "native-runtime.json"
        if not (runtime / "native-runtime.json").is_file():
            raise RuntimeError(f"缺少 native-runtime.json：{runtime}")
        try:
            raw_config = json.loads(config_path.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"native-runtime.json 无法读取：{exc}") from exc
        if not isinstance(raw_config, dict):
            raise RuntimeError("native-runtime.json 格式不正确")
        speech_only = bool(raw_config.get("speechOnly"))
        if speech_only and self.voice_pack_dir:
            raise RuntimeError("这是固定音色的便携运行时（speechOnly），只能使用内置音色；请改用完整运行时，或切回内置音色")
        self.speech_only = speech_only

        stage("validating", "正在检查运行时与模型文件")
        pkg, native_engine, abi, runtime_config, reference_cache, voice_pack = _import_runtime_package(runtime)
        self._pkg, self._abi, self._refcache = pkg, abi, reference_cache
        self._native_engine = native_engine
        self._reference_cache = reference_cache
        self._voice_pack_module = voice_pack

        if self.voice_pack_dir and not self.voice_pack_dir.is_dir():
            raise RuntimeError(f"音色包目录不存在：{self.voice_pack_dir}")

        stage("selecting_device", "正在选择推理设备")
        device = self._choose_device(native_engine, raw_config)
        self.device_name = str(device.get("name", ""))
        self.device_type = device.get("kind")

        stage("validating", "正在校验模型哈希与参考音频")
        # 不往只读运行时目录写缓存；指定 --verify-cache 时把校验回执放到插件数据目录。
        config = self._settings_with_verify_cache(native_engine, runtime, device_name=self.device_name)
        self.config = config
        self.device_name = str(config.get("deviceName", self.device_name))
        self.device_type = config.get("deviceType", self.device_type)

        stage("check_memory", "正在检查可用内存")
        self._check_memory(native_engine, config)

        self._configure_runtime(native_engine, config, device)
        stage("loading", "正在加载原生引擎与模型")
        self.dll, self.init = self._load_library(native_engine, abi, config)
        self.ctx = self.dll.qt_init(C.byref(self.init))
        if not self.ctx:
            hint = "（Flash Attention 已开启，若驱动/模型不支持请在配置中关闭 softvoiceFlashAttention）" if self.flash_attention else ""
            raise RuntimeError(f"加载模型失败{hint}：{self._last_error()}")

        stage("extracting", "正在准备参考音色特征")
        self._prepare_voice_features(native_engine, abi, config, reference_cache, voice_pack)
        stage("warming", "正在预热推理引擎")
        try:
            warm_started = time.perf_counter()
            self.warm()
            self._warm_ms = (time.perf_counter() - warm_started) * 1000.0
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"推理引擎预热失败：{exc}") from exc
        stage("warming", f"推理引擎预热完成（{self._warm_ms:.0f} ms）")
        self._ready = True
        stage("ready", f"已就绪：{self.device_name}")

    # ------------------------------------------------------------ 推理

    def health_voice(self) -> dict:
        return {
            "key": self.voice_info.get("key") or VOICE_KEY_BUILTIN,
            "name": self.voice_info.get("name"),
            "sha256": self.voice_info.get("sha256"),
            "frames": self.voice_info.get("frames"),
            "emotions": list(self._emotions_info),
        }

    def warm(self) -> None:
        """启动时常驻预热：跑一小段短句编译推理管线/内核（Vulkan/Metal），避免第一句真正台词卡十几秒。"""
        self.synthesize("你好。", "zh", lambda _samples: None, warming=True)

    def synthesize(self, text: str, language: str, on_samples, cancel_event=None, *, warming: bool = False, emotion: str | None = None, seed: int | None = None) -> dict:
        if not self.ctx or not self._voice_states or (not warming and not self._ready):
            raise RuntimeError("SoftVoice 引擎尚未就绪")
        if language not in LANG_MAP:
            raise ValueError("unsupported language")
        if not self.dll or not self._abi:
            raise RuntimeError("原生引擎尚未加载")
        resolved_emotion = self.resolve_emotion(emotion)
        state = self._voice_states.get(resolved_emotion) or self._voice_states.get("")
        if state is None:
            raise RuntimeError("SoftVoice 引擎尚未就绪")
        voice = state["voice"]
        abi = self._abi
        dll = self.dll
        p = abi.Params()
        dll.qt_tts_default_params(C.byref(p))
        native_text = complete_native_piece(text, language)
        token_limit = 9 if warming else max_new_tokens_for_text(native_text)
        p.text = native_text.encode("utf-8")
        p.lang = LANG_MAP[language].encode("utf-8")
        p.ref_text = str(state["text"]).encode("utf-8")
        p.speaker = None
        p.ref_spk_emb = voice.ref_spk_emb
        p.ref_spk_dim = voice.ref_spk_dim
        p.ref_codes = voice.ref_codes
        p.ref_T = voice.ref_T
        # P2 fast 预设：沿用 softvoice-stream 的采样口径（seed 21 / 0.81 / 0.68）。
        p.seed = 21 if seed is None else int(seed)
        p.max_new_tokens = token_limit
        p.temperature = 0.81
        p.top_k = 50
        p.top_p = 1.0
        p.repetition_penalty = 1.05
        p.subtalker_temperature = 0.68
        p.subtalker_top_k = 50
        p.subtalker_top_p = 1.0

        errors: list[BaseException] = []
        total_samples = 0
        first_chunk_ms = None
        trace: list[tuple[float, int]] = []
        started = time.perf_counter()

        @abi.Cancel
        def cancel(_user):
            return bool(errors) or (cancel_event is not None and cancel_event.is_set()) or (time.perf_counter() - started > 60)

        @abi.Chunk
        def chunk(ptr, n, _user):
            nonlocal total_samples, first_chunk_ms
            if cancel_event is not None and cancel_event.is_set():
                return False
            try:
                if not ptr or n <= 0:
                    raise RuntimeError("Invalid audio buffer")
                samples = np.ctypeslib.as_array(ptr, shape=(n,)).copy()
                if not np.isfinite(samples).all():
                    raise RuntimeError("Non-finite audio")
                total_samples += int(n)
                trace.append((time.perf_counter() - started, int(n)))
                if first_chunk_ms is None:
                    first_chunk_ms = (time.perf_counter() - started) * 1000.0
                on_samples(samples)
                return True
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)
                return False

        p.cancel = cancel
        p.on_chunk = chunk
        out = abi.Audio()
        try:
            status = dll.qt_synthesize(self.ctx, C.byref(p), C.byref(out))
        finally:
            try:
                dll.qt_audio_free(C.byref(out))
            except Exception:
                pass
        if errors:
            raise errors[0]
        if status:
            raise RuntimeError(f"原生合成失败：{self._last_error()}")
        if not total_samples:
            raise RuntimeError("模型没有返回声音")
        if not warming and total_samples >= token_limit * HOP:
            raise SoftvoiceGenerationTruncated(
                f"生成达到上限（{total_samples / SR:.1f} 秒，seed {p.seed}），输出可能不完整"
            )
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        return {
            "samples": total_samples,
            "seconds": total_samples / SR,
            "firstChunkMs": first_chunk_ms,
            "synthesisMs": elapsed_ms,
            "trace": trace,
        }

    def close(self) -> None:
        self._ready = False
        dll = self.dll
        if dll:
            try:
                if self._voice_from_dll and self.voice is not None:
                    dll.qt_voice_ref_free(C.byref(self.voice))
            except Exception:
                pass
            try:
                if self.ctx:
                    dll.qt_free(self.ctx)
            except Exception:
                pass
        self.ctx = None
        self.voice = None
        self._python_arrays = None
        self._voice_from_dll = False
        self._voice_states = {}
        self._emotions_info = []
        for handle in self._dll_dirs:
            try:
                handle.close()
            except Exception:
                pass
        self._dll_dirs = []
        self.dll = None


class SoftvoiceWorker:
    """P2 低延迟三件：整句缓存（8 MiB）、起播 gate（fast/stable）、开头静音裁剪。"""

    def __init__(self, engine: SoftvoiceEngine, *, cache_enabled: bool, gate_mode: str, head_trim_ms: int):
        self.engine = engine
        self.cache_enabled = bool(cache_enabled)
        self.gate_mode = gate_mode if gate_mode in ("fast", "stable") else "fast"
        self.head_trim_ms = max(0, min(40, int(head_trim_ms)))
        self.pre_roll = int(round(self.head_trim_ms * SR / 1000.0))
        self.cache = SimplePCMCache(8 * 1024**2)
        self.lock = threading.Lock()
        self.recent = 0.0

    def cache_key(self, line: str, language: str, emotion: str = ""):
        info = self.engine.voice_info
        return (
            str(info.get("key") or VOICE_KEY_BUILTIN),
            str(info.get("sha256") or ""),
            emotion,
            language,
            line.strip(),
        )

    def synth(self, line: str, language: str, send, on_meta=None, emotion: str | None = None) -> dict:
        if not isinstance(line, str) or not (1 <= len(line.strip()) <= MAX_CHARS) or "\0" in line:
            raise ValueError("Expected 1-60 characters")
        if language not in LANG_MAP:
            raise ValueError("unsupported language")
        line = line.strip()
        resolved_emotion = self.engine.resolve_emotion(emotion)
        with self.lock:
            key = self.cache_key(line, language, resolved_emotion)
            hit = self.cache.get(key) if self.cache_enabled else None
            if hit is not None:
                if on_meta is not None:
                    on_meta(True)
                for block in hit:
                    send(pcm16(block))
                return {"hit": True}
            emitted: list[np.ndarray] = []

            def gate_send(samples: np.ndarray) -> None:
                if samples is None or len(samples) == 0:
                    return
                arr = np.asarray(samples, dtype=np.float32)
                if self.cache_enabled:
                    emitted.append(arr.copy())
                send(pcm16(arr))

            def make_gate() -> Gate:
                return Gate(
                    gate_send,
                    stable=self.gate_mode == "stable",
                    recent=self.recent,
                    timer=threading.Timer,
                    pre_roll=self.pre_roll,
                )

            if len(line) <= BUFFER_RETRY_CHARS:
                # 短句先整段缓冲并校验：固定 seed 偶发退化成超长串时换 seed 重试，
                # 避免把半截无效音频先流给客户端；短句本身生成很快，缓冲增加的延迟很小。
                chosen = None
                last_truncated: BaseException | None = None
                for attempt, seed in enumerate(RETRY_SEEDS):
                    blocks: list[np.ndarray] = []
                    peak = 0.0

                    def collect(samples: np.ndarray) -> None:
                        nonlocal peak
                        if samples is None or len(samples) == 0:
                            return
                        arr = np.asarray(samples, dtype=np.float32)
                        peak = max(peak, float(np.max(np.abs(arr))))
                        blocks.append(arr.copy())

                    try:
                        result = self.engine.synthesize(
                            line, language, collect, emotion=resolved_emotion, seed=seed,
                        )
                    except SoftvoiceGenerationTruncated as exc:
                        last_truncated = exc
                        if attempt + 1 < len(RETRY_SEEDS):
                            print(
                                f"[softvoice] 短句生成超长（seed {seed}），换 seed {RETRY_SEEDS[attempt + 1]} 重试：{line[:24]}",
                                file=sys.stderr, flush=True,
                            )
                        continue
                    if peak <= 0.002:
                        raise RuntimeError("模型输出静音")
                    chosen = (seed, blocks, result)
                    break
                if chosen is None:
                    raise last_truncated or RuntimeError("模型没有返回声音")
                seed, blocks, result = chosen
                if on_meta is not None:
                    on_meta(False)
                gate = make_gate()
                try:
                    for block in blocks:
                        gate.push(block)
                    gate.flush()
                finally:
                    gate.abort()
                trace = result["trace"]
                final_seed = seed
            else:
                if on_meta is not None:
                    on_meta(False)
                gate = make_gate()

                def receive(samples: np.ndarray) -> None:
                    nonlocal peak_for_stream
                    if samples is None or len(samples) == 0:
                        return
                    arr = np.asarray(samples, dtype=np.float32)
                    peak_for_stream = max(peak_for_stream, float(np.max(np.abs(arr))))
                    gate.push(arr)

                peak_for_stream = 0.0
                try:
                    trace = self.engine.synthesize(
                        line, language, receive, emotion=resolved_emotion, seed=STREAM_SEED,
                    )["trace"]
                    if peak_for_stream <= 0.002:
                        raise RuntimeError("模型输出静音")
                    gate.flush()
                finally:
                    gate.abort()
                final_seed = STREAM_SEED
            if len(trace) > 2:
                self.recent = min(0.215, max(0.90 * self.recent, trace[2][0] - trace[1][0]))
            if self.cache_enabled and emitted:
                self.cache.put(key, emitted)
            return {
                "hit": False,
                "trace": trace,
                "skip": gate.skip,
                "removedPeak": gate.max_peak_removed,
                "schedule": gate.schedule,
                "seed": final_seed,
            }


class SoftvoiceHTTPServer:
    """独立 HTTP 服务：ThreadingHTTPServer + 全局合成锁，保证 GPU 一次只算一段。"""

    def __init__(self, port: int, token: str, worker: SoftvoiceWorker, status: dict):
        import http.server

        self.port = port
        self.token = token
        self.worker = worker
        self.engine = worker.engine
        self.status = status
        self.synth_lock = threading.Lock()
        self.httpd = None
        self._handler_cls = None

        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            timeout = 15
            disable_nagle_algorithm = True

            def log_message(self, *args):
                pass

            def _check_origin(self) -> bool:
                host = self.headers.get("Host")
                if host != f"127.0.0.1:{outer.port}":
                    return False
                if self.client_address[0] != "127.0.0.1":
                    return False
                for blocked in ("Origin", "Sec-Fetch-Site", "Transfer-Encoding"):
                    if self.headers.get(blocked) is not None:
                        return False
                return True

            def _authorized(self) -> bool:
                value = self.headers.get("Authorization", "")
                expected = f"Bearer {outer.token}"
                return hmac.compare_digest(value, expected)

            def _start_headers(self, status: int, headers: dict):
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, str(v))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True

            def _reply(self, status: int, data: bytes, mime: str = "application/json", **extra):
                self._start_headers(status, {"Content-Length": len(data), "Content-Type": mime, **extra})
                self.wfile.write(data)

            def _json(self, status: int, obj, **extra):
                self._reply(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"), **extra)

            def do_GET(self):
                if not self._check_origin():
                    self._json(403, {"error": "forbidden host"})
                    return
                if not self._authorized():
                    self._json(401, {"error": "unauthorized"})
                    return
                if self.path != "/health":
                    self._json(404, {"error": "not found"})
                    return
                self._json(200, outer.health_payload())

            def _read_json_body(self) -> dict:
                lengths = self.headers.get_all("Content-Length", [])
                if len(lengths) != 1:
                    raise ValueError("length")
                size = int(lengths[0])
                if not (1 <= size <= MAX_BODY) or self.headers.get_content_type() != "application/json":
                    raise ValueError("content-type or size")
                body = self.rfile.read(size)
                request = json.loads(body.decode("utf-8"))
                if not isinstance(request, dict):
                    raise ValueError("expected a JSON object")
                return request

            def do_POST(self):
                if not self._check_origin():
                    self._json(403, {"error": "forbidden host"})
                    return
                if not self._authorized():
                    self._json(401, {"error": "unauthorized"})
                    return
                if self.path == "/v1/voice/switch":
                    try:
                        request = self._read_json_body()
                        voice_pack_dir = request.get("voicePackDir", "")
                        emotions_manifest = request.get("emotionsManifest", "")
                        if not isinstance(voice_pack_dir, str) or not isinstance(emotions_manifest, str):
                            raise ValueError("voicePackDir and emotionsManifest must be strings")
                    except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                        self._json(400, {"error": f"bad request: {exc}"})
                        return
                    if not outer.synth_lock.acquire(timeout=60):
                        self._json(503, {"error": "busy switching voice, retry later", "retryAfterMs": 150}, **{"Retry-After": "1"})
                        return
                    try:
                        voice = outer.engine.switch_voice(voice_pack_dir, emotions_manifest)
                        self._json(200, {"ok": True, "voice": voice})
                    except Exception as exc:  # noqa: BLE001
                        print(f"[softvoice] voice switch error: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
                        self._json(400, {"error": str(exc) or "voice switch failed"})
                    finally:
                        outer.synth_lock.release()
                    return
                if self.path != "/v1/audio/speech":
                    self._json(404, {"error": "not found"})
                    return
                try:
                    request = self._read_json_body()
                    text = validate_input(request.get("input"))
                    language = request.get("language", "zh")
                    if not isinstance(language, str) or language not in LANG_MAP:
                        self._json(400, {"error": "unsupported language"})
                        return
                    emotion = request.get("emotion", "")
                    if emotion is not None and not isinstance(emotion, str):
                        raise ValueError("emotion must be a string")
                    emotion = emotion or ""
                    stream = request.get("stream", True)
                    if type(stream) is not bool or stream is not True:
                        raise ValueError("stream must be true")
                    if request.get("response_format", "pcm") != "pcm":
                        raise ValueError("response_format must be pcm")
                except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                    self._json(400, {"error": f"bad request: {exc}"})
                    return

                if not outer.synth_lock.acquire(blocking=False):
                    self._json(429, {"error": "busy", "retryAfterMs": 150}, **{"Retry-After": "1"})
                    return
                begun = False
                cache_hit = False
                try:
                    def on_meta(hit: bool):
                        nonlocal cache_hit
                        cache_hit = bool(hit)

                    def on_pcm(data: bytes):
                        nonlocal begun
                        if not begun:
                            begun = True
                            self._start_headers(200, {
                                "Content-Type": "audio/pcm",
                                "Transfer-Encoding": "chunked",
                                "X-Softvoice-Sample-Rate": str(SR),
                                "X-Softvoice-Voice": str(outer.health_voice().get("key") or VOICE_KEY_BUILTIN),
                                "X-Softvoice-Cache": "hit" if cache_hit else "miss",
                            })
                        for offset in range(0, len(data), 30720):
                            block = data[offset:offset + 30720]
                            self.wfile.write(f"{len(block):x}\r\n".encode("ascii") + block + b"\r\n")
                        self.wfile.flush()

                    outer.worker.synth(text, language, on_pcm, on_meta, emotion=emotion)
                    if not begun:
                        raise RuntimeError("模型没有返回声音")
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except (ConnectionError, TimeoutError, BrokenPipeError):
                    self.close_connection = True
                except Exception as exc:  # noqa: BLE001
                    print(f"[softvoice] synthesis error: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
                    if not begun:
                        try:
                            self._json(500, {"error": str(exc) or "synthesis failed"})
                        except Exception:
                            self.close_connection = True
                    else:
                        self.close_connection = True
                finally:
                    outer.synth_lock.release()

        self._handler_cls = Handler

    def bind(self):
        import http.server

        outer = self

        class Server(http.server.ThreadingHTTPServer):
            daemon_threads = True
            allow_reuse_address = False

            def server_bind(self):
                if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                    try:
                        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                    except OSError:
                        pass
                http.server.HTTPServer.server_bind(self)

        self.httpd = Server(("127.0.0.1", self.port), self._handler_cls)
        self.port = self.httpd.server_address[1]

    def serve_forever(self):
        assert self.httpd is not None
        self.httpd.serve_forever(0.1)

    def shutdown(self):
        if self.httpd is not None:
            try:
                self.httpd.shutdown()
                self.httpd.server_close()
            except Exception:
                pass
            self.httpd = None

    def health_voice(self) -> dict:
        return self.engine.health_voice()

    def health_payload(self) -> dict:
        st = self.status
        payload = {
            "ready": bool(st.get("ready")),
            "phase": st.get("phase", "starting"),
            "voice": self.engine.health_voice(),
            "sampleRate": SR,
            "language": list(LANG_MAP.keys()),
            "backend": "vulkan",
            "fast": {
                "refPadFrames": int(self.engine.applied_pad),
                "flashAttention": bool(self.engine.flash_attention),
            },
            "cache": {
                "enabled": bool(self.worker.cache_enabled),
                "bytes": int(self.worker.cache.bytes),
                "maxBytes": int(self.worker.cache.maximum),
            },
            "gate": str(self.worker.gate_mode),
        }
        if st.get("problem"):
            payload["problem"] = st["problem"]
        if self.engine.device_name:
            payload["device"] = self.engine.device_name
        if self.engine.device_type:
            payload["deviceType"] = self.engine.device_type
        if self.engine.devices:
            payload["devices"] = self.engine.devices
        if self.engine._engine_version:
            payload["engineVersion"] = self.engine._engine_version
        return payload


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description="SoftVoice worker (P2 fast preset)")
    ap.add_argument("--runtime", required=True)
    ap.add_argument("--voice-pack", default="")
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--token", default="")
    ap.add_argument("--list-devices", action="store_true")
    ap.add_argument("--device", default="")
    ap.add_argument("--ref-pad-frames", type=int, default=8)
    ap.add_argument("--flash-attention", type=int, choices=[0, 1], default=1)
    ap.add_argument("--cache", type=int, choices=[0, 1], default=1)
    ap.add_argument("--gate", choices=["fast", "stable", "flush"], default="fast")
    ap.add_argument("--head-trim-ms", type=int, default=8)
    ap.add_argument("--verify-cache", default="")
    ap.add_argument("--emotions-manifest", default="")
    args = ap.parse_args(argv)
    if not args.list_devices:
        if not (1 <= args.port <= 65535):
            ap.error("--port 必须在 1..65535")
        if not args.token:
            ap.error("--token 不能为空")
    if args.ref_pad_frames < 0 or args.ref_pad_frames > 16:
        ap.error("--ref-pad-frames 必须在 0..16")
    if args.head_trim_ms < 0 or args.head_trim_ms > 40:
        ap.error("--head-trim-ms 必须在 0..40")
    return args


def main(argv=None) -> int:
    args = parse_args(argv)
    runtime = Path(args.runtime).resolve()
    if args.list_devices:
        # 供插件面板枚举可选推理设备（不加载模型）；输出单行 JSON 到 stdout。
        try:
            _, native_engine, *_ = _import_runtime_package(runtime)
            devices = native_engine.vulkan_devices()
            print(json.dumps({"devices": devices}, ensure_ascii=False), flush=True)
            return 0
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"devices": [], "problem": str(exc)}, ensure_ascii=False), flush=True)
            return 1
    status = {"ready": False, "phase": "starting", "problem": None}

    def stage(phase: str, detail: str):
        status["phase"] = phase
        print(f"[softvoice] {detail}", file=sys.stderr, flush=True)

    engine = SoftvoiceEngine(
        runtime,
        args.voice_pack,
        args.device,
        ref_pad_frames=args.ref_pad_frames,
        flash_attention=args.flash_attention == 1,
        verify_cache_dir=args.verify_cache,
        emotions_manifest=args.emotions_manifest,
    )
    worker = SoftvoiceWorker(
        engine,
        cache_enabled=args.cache == 1,
        gate_mode=args.gate,
        head_trim_ms=args.head_trim_ms,
    )
    server = SoftvoiceHTTPServer(args.port, args.token, worker, status)
    try:
        server.bind()
    except Exception as exc:  # noqa: BLE001
        print(f"[softvoice] 无法监听 127.0.0.1:{args.port}：{exc}", file=sys.stderr, flush=True)
        return 1

    thread = threading.Thread(target=server.serve_forever, name="softvoice-http", daemon=True)
    thread.start()

    stop = threading.Event()

    def on_signal(_signum, _frame):
        stop.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, on_signal)
        except Exception:
            pass

    try:
        quiet_native_logs()
        engine.load(on_stage=stage)
    except Exception as exc:  # noqa: BLE001
        status["phase"] = "error"
        status["problem"] = str(exc)
        print(f"[softvoice] 启动失败：{exc}", file=sys.stderr, flush=True)
        traceback.print_exc(file=sys.stderr)
        try:
            engine.close()
        except Exception:
            pass
        server.shutdown()
        return 1

    status["ready"] = True
    status["phase"] = "ready"
    status["problem"] = None
    try:
        while not stop.wait(1.0):
            pass
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        engine.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
