"""macOS (Apple Silicon / Metal) runtime config loader for the SoftVoice worker.

Upstream native_engine.py is Windows/Vulkan-only (WinDLL vulkan-1.dll, kernel32,
add_dll_directory). This module keeps the small surface the worker uses
(reference / REFERENCE_TEXT / vulkan_devices / settings / configure_vulkan) while
loading libqwen.dylib through ctypes.CDLL and describing the single Metal device.

native-runtime.json (macOS):
  {"dylib": "native/libqwen.dylib",
   "dylibSha256": "...",                          (optional; computed when absent)
   "model": "models/qwen3-tts-talker.gguf",
   "codec": "models/qwen3-tts-tokenizer.gguf",
   "modelSha256": "...", "codecSha256": "...",    (optional)
   "kvContext": 1024, "compactGraphs": true,
   "streamTextEmbedding": true, "adaptiveKv": true}
`dll` / `dllSha256` are accepted as aliases of `dylib` / `dylibSha256`.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from .config import REFERENCE_TEXT, reference  # noqa: F401  (re-exported for worker)
from .native_abi import Audio, Cancel, Chunk, F32, I32, Init, Params, Voice  # noqa: F401

METAL_DEVICE = {'index': 0, 'name': 'Apple Metal GPU', 'kind': 'integrated', 'vendorId': 0}


def vulkan_devices():
    """The worker asks for "devices"; on macOS the only backend is the Apple Metal GPU."""
    return [dict(METAL_DEVICE)]


def integrated_devices():
    return [{'index': 0, 'name': METAL_DEVICE['name']}]


def explicit_device(name):
    if name and name == METAL_DEVICE['name']:
        return dict(METAL_DEVICE)
    raise RuntimeError(f'找不到指定的 Metal 设备：{name}；当前仅有 {METAL_DEVICE["name"]}')


def integrated_device(name=None):
    if name and name != METAL_DEVICE['name']:
        raise RuntimeError(f'找不到指定的 Metal 设备：{name}；当前仅有 {METAL_DEVICE["name"]}')
    return 0


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for block in iter(lambda: handle.read(8 * 1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def _resolve_file(runtime: Path, value, label: str) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise ValueError('Missing native runtime file: ' + label)
    path = Path(value)
    if not path.is_absolute():
        path = runtime / path
    path = path.resolve()
    if not path.is_file():
        raise ValueError('Missing native runtime file: ' + label)
    return path


def settings(runtime, *, cached_verification=False, device_name=None):
    runtime = Path(runtime).resolve()
    config = json.loads((runtime / 'native-runtime.json').read_text(encoding='utf-8'))
    if not isinstance(config, dict):
        raise ValueError('native-runtime.json must be a JSON object')
    lib_key = 'dylib' if config.get('dylib') else 'dll'
    lib_path = _resolve_file(runtime, config.get(lib_key), 'dylib')
    model_path = _resolve_file(runtime, config.get('model'), 'model')
    codec_path = _resolve_file(runtime, config.get('codec'), 'codec')

    lib_sha = config.get('dylibSha256') or config.get('dllSha256')
    if not isinstance(lib_sha, str) or not lib_sha.strip():
        lib_sha = _sha256_file(lib_path)
    lib_sha = lib_sha.strip().lower()

    from . import integrity_cache
    cache = (runtime / 'integrity-cache') if cached_verification else None
    integrity_cache.verify(lib_path, lib_sha, cache)
    for path, key in ((model_path, 'modelSha256'), (codec_path, 'codecSha256')):
        expected = config.get(key)
        if isinstance(expected, str) and expected.strip():
            integrity_cache.verify(path, expected.strip().lower(), cache)

    context = config.get('kvContext', 4096)
    if type(context) is not int or context < 1024 or context > 4096 or context % 256:
        raise ValueError('kvContext must be a multiple of 256 between 1024 and 4096')
    for key in ('compactGraphs', 'streamTextEmbedding', 'adaptiveKv'):
        if type(config.get(key, False)) is not bool:
            raise ValueError(key + ' must be boolean')

    resolved = dict(config)
    resolved.pop('dll', None)  # normalise to the single key the worker loads
    resolved.pop('dllDirectories', None)
    resolved.update({
        'dylib': str(lib_path),
        'dll': str(lib_path),
        'dllSha256': lib_sha,
        'model': str(model_path),
        'codec': str(codec_path),
        'kvContext': context,
        'deviceIndex': METAL_DEVICE['index'],
        'deviceName': METAL_DEVICE['name'],
        'deviceType': METAL_DEVICE['kind'],
        'vendorId': METAL_DEVICE['vendorId'],
    })
    reference()
    return resolved


def configure_vulkan(config):
    """No Vulkan on macOS: ggml_backend_init_best() picks the Metal GPU automatically."""
    return {'backend': 'metal'}
