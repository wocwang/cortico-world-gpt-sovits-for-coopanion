/**
 * SoftVoice（轻核语音）完整运行时的托管下载与安装。
 *
 * 上游 v0.5.8 官方 Release 是固定音色 speechOnly 精简便携包；这里按上游
 * `scripts/setup_native.py` 钉住的同一组完整 Q8 GGUF 模型替换掉精简模型，
 * 生成去掉 `speechOnly` 的完整 `native-runtime.json`，从而无需在本机安装
 * LLVM MinGW / CMake / Vulkan SDK 编译 qwentts.cpp，也能支持自建音色包。
 *
 * 与 gsv.cpp 安装器同一套规矩：下到 `<目录>.partial/`、校验 SHA-256、解压、
 * 检查布局，最后整体改名到位；只写插件托管的运行时目录，不碰用户自备目录。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { SOFTVOICE_DOWNLOAD_BYTES, SOFTVOICE_FULL_MODELS, SOFTVOICE_PORTABLE, SOFTVOICE_VERSION } from './catalog.ts';
import { assertFreeSpace, extract, fetchVerified, Job, removeTreeSafely, sourceLabel } from './install.ts';
import { inspectSoftvoiceRuntime, softvoicePathProblem } from './softvoice.ts';

const isInside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/** 把便携清单里的相对/绝对路径统一成相对运行时根的安全路径。 */
function runtimeRelative(root: string, value: unknown, fallback: string): string {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  if (!isInside(root, abs)) throw new Error(`便携清单里的运行时文件路径越界：${raw}`);
  return relative(root, abs);
}

/**
 * 生成托管完整运行时的 `native-runtime.json`（纯函数，便于单测）：
 * 去掉 `speechOnly`、切到完整模型与绝对路径、补齐 DLL 目录，清掉便携包的设备字段。
 */
export function softvoiceFullRuntimeConfig(
  targetRoot: string,
  portableRuntime: Record<string, unknown>,
): Record<string, unknown> {
  const root = resolve(targetRoot);
  const cfg: Record<string, unknown> = { ...portableRuntime };
  delete cfg.speechOnly;
  delete cfg.deviceIndex;
  delete cfg.deviceName;
  delete cfg.deviceType;
  delete cfg.vendorId;
  delete cfg.deviceSelectedExplicitly;

  const rel = (value: unknown, fallback: string): string => {
    const raw = typeof value === 'string' && value.trim() ? value.trim() : fallback;
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
    if (!isInside(root, abs)) throw new Error(`便携清单里的运行时文件路径越界：${raw}`);
    return relative(root, abs);
  };
  const dllRel = rel(cfg.dll, 'native/libqwen.dll');
  const modelRel = rel(cfg.model, 'models/model-speech-only-Q8.gguf');
  const codecRel = rel(cfg.codec, 'models/codec-speech-only-Q8.gguf');
  cfg.dll = join(root, dllRel);
  cfg.model = join(root, modelRel);
  cfg.codec = join(root, codecRel);
  cfg.dllDirectories = [join(root, 'native')];
  if (typeof cfg.kvContext !== 'number') cfg.kvContext = 1024;
  if (typeof cfg.compactGraphs !== 'boolean') cfg.compactGraphs = true;
  if (typeof cfg.streamTextEmbedding !== 'boolean') cfg.streamTextEmbedding = true;
  if (typeof cfg.adaptiveKv !== 'boolean') cfg.adaptiveKv = true;
  return cfg;
}

function moveFile(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  rmSync(target, { force: true });
  try {
    renameSync(source, target);
  } catch {
    // 跨盘或占用时退回复制；随后删除临时源文件。
    copyFileSync(source, target);
    rmSync(source, { force: true });
  }
}

export class SoftvoiceJob extends Job {
  constructor(
    private readonly root: () => string,
    /** 替换目录前调用：Windows 上 worker 开着会锁住 DLL/模型文件。 */
    private readonly beforeReplace: () => Promise<void> = async () => {},
  ) {
    super();
  }

  dir(): string {
    return join(this.root(), 'softvoice', SOFTVOICE_VERSION);
  }

  bytes(): number {
    return SOFTVOICE_DOWNLOAD_BYTES;
  }

  protected present(): boolean {
    return inspectSoftvoiceRuntime(this.dir()).ok;
  }

  protected async work(signal: AbortSignal): Promise<void> {
    if (process.platform !== 'win32') throw new Error('SoftVoice 完整运行时目前只有 Windows x64 版');
    const dir = this.dir();
    const pathIssue = softvoicePathProblem(dir);
    if (pathIssue) throw new Error(pathIssue);
    const partial = `${dir}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    assertFreeSpace(dir, SOFTVOICE_DOWNLOAD_BYTES);

    const total = SOFTVOICE_DOWNLOAD_BYTES;
    this.state.total = total;
    this.state.done = 0;
    let completed = 0;

    const download = async (asset: typeof SOFTVOICE_PORTABLE): Promise<string> => {
      const dest = join(partial, '.downloads', asset.path);
      mkdirSync(dirname(dest), { recursive: true });
      this.state.detail = `${asset.path}`;
      await fetchVerified(
        asset.sources,
        dest,
        asset.bytes,
        asset.sha256,
        (n) => { this.state.done = Math.min(total, this.state.done + n); },
        signal,
        {
          resume: true,
          onStart: (size) => { this.state.done = Math.min(total, completed + size); },
          onSource: (url) => { this.state.detail = `${asset.path} · 来源 ${sourceLabel(url)}`; },
        },
      );
      completed += asset.bytes;
      this.state.done = Math.min(total, completed);
      return dest;
    };

    const archive = await download(SOFTVOICE_PORTABLE);
    this.state.detail = '正在解压上游便携包';
    await extract(archive, partial);
    rmSync(archive, { force: true });

    const portableManifestPath = join(partial, 'portable-manifest.json');
    if (!existsSync(portableManifestPath)) {
      throw new Error('上游便携包缺少 portable-manifest.json，无法生成完整运行时配置');
    }
    let portable: { runtime?: unknown };
    try {
      portable = JSON.parse(readFileSync(portableManifestPath, 'utf8')) as { runtime?: unknown };
    } catch {
      throw new Error('上游便携包的 portable-manifest.json 无法解析');
    }
    const portableRuntime = portable.runtime;
    if (!portableRuntime || typeof portableRuntime !== 'object' || Array.isArray(portableRuntime)) {
      throw new Error('上游便携包缺少 runtime 配置');
    }
    const runtime = portableRuntime as Record<string, unknown>;

    const relDll = runtimeRelative(partial, runtime.dll, 'native/libqwen.dll');
    const relModel = runtimeRelative(partial, runtime.model, 'models/model-speech-only-Q8.gguf');
    const relCodec = runtimeRelative(partial, runtime.codec, 'models/codec-speech-only-Q8.gguf');
    if (!existsSync(join(partial, relDll))) throw new Error('上游便携包缺少推理引擎 DLL');
    if (!existsSync(join(partial, relModel)) || !existsSync(join(partial, relCodec))) {
      throw new Error('上游便携包缺少语音模型文件');
    }

    // 下载完整 Q8 模型并按上游便携包原本引用的模型路径替换掉 speechOnly 文件。
    const downloadedModels: string[] = [];
    for (const asset of SOFTVOICE_FULL_MODELS) {
      const path = await download(asset);
      downloadedModels.push(path);
    }
    const talker = downloadedModels.find((p) => p.toLowerCase().includes('talker'));
    const tokenizer = downloadedModels.find((p) => p.toLowerCase().includes('tokenizer'));
    if (!talker || !tokenizer) throw new Error('缺少完整 Q8 模型文件');
    this.state.detail = '正在用完整 Q8 模型替换精简模型';
    moveFile(talker, join(partial, relModel));
    moveFile(tokenizer, join(partial, relCodec));
    rmSync(join(partial, '.downloads'), { recursive: true, force: true });

    // native-runtime.json 写最终托管目录的绝对路径（改名后即生效）。
    const fullRuntime = {
      ...runtime,
      dll: relDll,
      model: relModel,
      codec: relCodec,
      speechOnly: undefined,
    };
    const config = softvoiceFullRuntimeConfig(dir, fullRuntime);
    writeFileSync(join(partial, 'native-runtime.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    writeFileSync(join(partial, 'cortico-softvoice.json'), JSON.stringify({
      id: 'softvoice',
      version: SOFTVOICE_VERSION,
      upstream: 'scarlet20252025-cloud/coopanion-soft-voice',
      models: SOFTVOICE_FULL_MODELS.map((m) => ({ file: m.path, bytes: m.bytes, sha256: m.sha256 })),
    }, null, 2));

    // 基础布局检查：最终配置里的 dll/model/codec 在 partial 里必须已经存在。
    for (const key of ['dll', 'model', 'codec'] as const) {
      const target = resolve(String(config[key]));
      const relTarget = runtimeRelative(dir, target, '');
      if (!relTarget || !existsSync(join(partial, relTarget))) {
        throw new Error(`安装后的完整运行时缺少 ${key}：${target}`);
      }
    }

    this.state.detail = '正在替换 SoftVoice 运行时目录';
    await this.beforeReplace();
    let stale: string | null = null;
    try {
      try {
        removeTreeSafely(dir);
      } catch {
        if (existsSync(dir)) {
          stale = `${dir}.old-${Date.now()}`;
          renameSync(dir, stale);
        }
      }
      renameSync(partial, dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EBUSY') {
        throw new Error('替换 SoftVoice 运行时目录失败：语音服务还在占用文件。请先停止 SoftVoice 再试一次。');
      }
      throw err;
    }
    if (stale) {
      try { removeTreeSafely(stale); } catch { /* 清不掉就留着，不影响这次安装 */ }
    }
  }
}
