/**
 * SoftVoice（轻核语音）运行时的托管下载与安装。
 *
 * - 首选「完整运行时整包」（ModelScope，约 1.27 GB）：解压即包含完整 Q8 模型与
 *   可提取音色特征的编码器（spk_enc / tok_enc），支持内置/预设/自建音色；
 * - 可选「上游便携包」（固定音色 speechOnly，约 1.17 GB）：装到独立目录，仅内置音色；
 * - 兜底：完整整包失败时，按旧流程下载上游便携包并从 hf-mirror 拉完整 Q8 模型替换。
 *
 * 与 gsv.cpp 安装器同一套规矩：下到 `<目录>.partial/`、校验 SHA-256、解压、
 * 检查布局，最后整体改名到位；只写插件托管的运行时目录，不碰用户自备目录。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { SOFTVOICE_COMPLETE_RUNTIME, SOFTVOICE_DOWNLOAD_BYTES, SOFTVOICE_FULL_MODELS, SOFTVOICE_LEGACY_DOWNLOAD_BYTES, SOFTVOICE_MAC_RUNTIME, SOFTVOICE_PORTABLE, SOFTVOICE_PORTABLE_DOWNLOAD_BYTES, SOFTVOICE_VERSION, softvoiceMacRuntimePublished, type PinnedFile } from './catalog.ts';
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
 * 生成托管运行时的 `native-runtime.json`（纯函数，便于单测）：
 * 切到绝对路径、补齐 DLL 目录，清掉便携包的设备字段。
 * `keepSpeechOnly=false`（默认，完整版）时去掉 `speechOnly`；便携版保留该段。
 */
export function softvoiceFullRuntimeConfig(
  targetRoot: string,
  portableRuntime: Record<string, unknown>,
  keepSpeechOnly = false,
): Record<string, unknown> {
  const root = resolve(targetRoot);
  const cfg: Record<string, unknown> = { ...portableRuntime };
  if (!keepSpeechOnly) delete cfg.speechOnly;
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

/** 便携运行时配置：保留 `speechOnly` 段（固定内置音色、不可提取新音色）。 */
export function softvoicePortableRuntimeConfig(
  targetRoot: string,
  portableRuntime: Record<string, unknown>,
): Record<string, unknown> {
  const cfg = softvoiceFullRuntimeConfig(targetRoot, portableRuntime, true);
  if (!cfg.speechOnly || typeof cfg.speechOnly !== 'object' || Array.isArray(cfg.speechOnly)) {
    throw new Error('便携清单缺少 speechOnly 配置');
  }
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

export type SoftvoiceInstallKind = 'full' | 'portable';

export class SoftvoiceJob extends Job {
  constructor(
    private readonly root: () => string,
    /** 替换目录前调用：Windows 上 worker 开着会锁住 DLL/模型文件。 */
    private readonly beforeReplace: () => Promise<void> = async () => {},
    private readonly kind: SoftvoiceInstallKind = 'full',
    /** 仅单测需要显式覆盖平台；默认跟随 process.platform。 */
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    super();
  }

  /** 完整版与便携版装在不同目录，可在「已安装模型」里分别删除。 */
  dir(): string {
    const base = join(this.root(), 'softvoice', SOFTVOICE_VERSION);
    return this.kind === 'portable' ? `${base}-portable` : base;
  }

  bytes(): number {
    if (this.platform === 'darwin') return this.kind === 'portable' ? 0 : SOFTVOICE_MAC_RUNTIME.bytes;
    return this.kind === 'portable' ? SOFTVOICE_PORTABLE_DOWNLOAD_BYTES : SOFTVOICE_DOWNLOAD_BYTES;
  }

  protected present(): boolean {
    return inspectSoftvoiceRuntime(this.dir(), this.platform, this.platform === 'darwin' ? 'arm64' : process.arch).ok;
  }

  protected async work(signal: AbortSignal): Promise<void> {
    if (this.kind === 'portable') return this.workPortable(signal);
    if (this.platform === 'darwin') return this.workMac(signal);
    return this.workFull(signal);
  }

  /**
   * macOS Apple Silicon 托管完整运行时：从 GitHub Release 下载官方自建整包
   * （qwentts.cpp Metal libqwen.dylib + Q8 模型 + 独立 Python），校验 SHA-256 后解压。
   * 运行时包尚未发布（catalog 里 bytes/sha256 未回填）时给出明确提示，引导自备或本机构建。
   */
  private async workMac(signal: AbortSignal): Promise<void> {
    if (!softvoiceMacRuntimePublished()) {
      throw new Error('macOS SoftVoice 托管运行时尚未发布（缺少已上传并经哈希校验的 macOS 整包）；请自备运行时目录，或在 Apple Silicon Mac 上运行 scripts/build-softvoice-mac.sh 自行构建');
    }
    const dir = this.dir();
    const partial = `${dir}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    try {
      assertFreeSpace(dir, SOFTVOICE_MAC_RUNTIME.bytes);
      this.state.total = SOFTVOICE_MAC_RUNTIME.bytes;
      this.state.done = 0;
      const archive = await this.fetchAsset(SOFTVOICE_MAC_RUNTIME, partial, signal, 0);
      this.state.detail = '正在解压 macOS 运行时';
      await extract(archive, partial);
      rmSync(archive, { force: true });
      rmSync(join(partial, '.downloads'), { recursive: true, force: true });
      const configPath = join(partial, 'native-runtime.json');
      if (!existsSync(configPath)) throw new Error('macOS 运行时不完整：缺少 native-runtime.json');
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(configPath, 'utf8'));
      } catch {
        throw new Error('macOS 运行时的 native-runtime.json 无法解析');
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('macOS 运行时的 native-runtime.json 格式不正确');
      if ((raw as Record<string, unknown>).speechOnly) throw new Error('macOS 运行时包不应是固定音色便携版');
      const report = inspectSoftvoiceRuntime(partial, 'darwin', 'arm64');
      if (!report.ok) throw new Error(`macOS 运行时不完整：${report.problem ?? '缺少必要文件'}`);
      writeFileSync(join(partial, 'cortico-softvoice.json'), JSON.stringify({
        id: 'softvoice',
        version: SOFTVOICE_VERSION,
        platform: 'darwin-arm64',
        upstream: 'scarlet20252025-cloud/coopanion-soft-voice',
        source: 'mac-archive',
        archive: {
          file: SOFTVOICE_MAC_RUNTIME.path,
          bytes: SOFTVOICE_MAC_RUNTIME.bytes,
          sha256: SOFTVOICE_MAC_RUNTIME.sha256,
        },
      }, null, 2));
      await this.replaceDir(dir, partial);
    } catch (err) {
      if (!signal.aborted) {
        try { removeTreeSafely(partial); } catch { /* 清不掉不影响报错 */ }
      }
      throw err;
    }
  }

  private async fetchAsset(asset: PinnedFile, partial: string, signal: AbortSignal, before: number): Promise<string> {
    const dest = join(partial, '.downloads', asset.path);
    mkdirSync(dirname(dest), { recursive: true });
    this.state.detail = asset.path;
    await fetchVerified(
      asset.sources,
      dest,
      asset.bytes,
      asset.sha256,
      (n) => { this.state.done = Math.min(this.state.total, this.state.done + n); },
      signal,
      {
        resume: true,
        onStart: (size) => { this.state.done = Math.min(this.state.total, before + size); },
        onSource: (url) => { this.state.detail = `${asset.path} · 来源 ${sourceLabel(url)}`; },
      },
    );
    this.state.done = Math.min(this.state.total, before + asset.bytes);
    return dest;
  }

  private async replaceDir(dir: string, partial: string): Promise<void> {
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

  private async workFull(signal: AbortSignal): Promise<void> {
    if (this.platform !== 'win32') throw new Error('SoftVoice 托管运行时下载只支持 Windows x64 与 macOS Apple Silicon；当前平台不可用');
    const dir = this.dir();
    const pathIssue = softvoicePathProblem(dir);
    if (pathIssue) throw new Error(pathIssue);
    const partial = `${dir}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    // 完整整包 + 解压峰值，以及旧流程下载两段；按较大的需求预先检查磁盘。
    assertFreeSpace(dir, SOFTVOICE_LEGACY_DOWNLOAD_BYTES);
    this.state.total = SOFTVOICE_COMPLETE_RUNTIME.bytes;
    this.state.done = 0;

    let completeError = '';
    try {
      // 首选：本仓整理的完整运行时整包（ModelScope）。
      const archive = await this.fetchAsset(SOFTVOICE_COMPLETE_RUNTIME, partial, signal, 0);
      this.state.detail = '正在解压完整运行时';
      await extract(archive, partial);
      rmSync(archive, { force: true });
      const configPath = join(partial, 'native-runtime.json');
      if (!existsSync(configPath)) throw new Error('完整运行时包缺少 native-runtime.json');
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(configPath, 'utf8'));
      } catch {
        throw new Error('完整运行时包的 native-runtime.json 无法解析');
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('完整运行时包的 native-runtime.json 格式不正确');
      if ((raw as Record<string, unknown>).speechOnly) throw new Error('完整运行时包里仍是固定音色精简模型');
      const config = softvoiceFullRuntimeConfig(dir, raw as Record<string, unknown>);
      for (const key of ['dll', 'model', 'codec'] as const) {
        const rel = runtimeRelative(dir, config[key], '');
        if (!rel || !existsSync(join(partial, rel))) throw new Error(`完整运行时包缺少 ${key}：${String(config[key])}`);
      }
      writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      writeFileSync(join(partial, 'cortico-softvoice.json'), JSON.stringify({
        id: 'softvoice',
        version: SOFTVOICE_VERSION,
        upstream: 'scarlet20252025-cloud/coopanion-soft-voice',
        source: 'full-archive',
        archive: {
          file: SOFTVOICE_COMPLETE_RUNTIME.path,
          bytes: SOFTVOICE_COMPLETE_RUNTIME.bytes,
          sha256: SOFTVOICE_COMPLETE_RUNTIME.sha256,
        },
      }, null, 2));
      await this.replaceDir(dir, partial);
      return;
    } catch (err) {
      if (signal.aborted) throw err;
      completeError = err instanceof Error ? err.message : String(err);
      // 完整包失败（还没上传/网络不通/校验不符）：清掉半成品，退回旧流程。
      removeTreeSafely(partial);
      mkdirSync(partial, { recursive: true });
      this.state.done = 0;
      this.state.total = SOFTVOICE_LEGACY_DOWNLOAD_BYTES;
    }

    try {
      let completed = 0;
      const archive = await this.fetchAsset(SOFTVOICE_PORTABLE, partial, signal, completed);
      completed += SOFTVOICE_PORTABLE.bytes;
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
        const path = await this.fetchAsset(asset, partial, signal, completed);
        completed += asset.bytes;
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
        source: 'portable+full-models',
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
      await this.replaceDir(dir, partial);
    } catch (err) {
      if (signal.aborted) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`完整运行时下载失败（${completeError || '未知原因'}），备用流程也失败：${message}`);
    }
  }

  private async workPortable(signal: AbortSignal): Promise<void> {
    if (this.platform === 'darwin') throw new Error('macOS 不提供便携版运行时；请使用完整版（一键下载或自备）');
    if (this.platform !== 'win32') throw new Error('SoftVoice 便携运行时目前只有 Windows x64 版；macOS 请使用完整版');
    const dir = this.dir();
    const pathIssue = softvoicePathProblem(dir);
    if (pathIssue) throw new Error(pathIssue);
    const partial = `${dir}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    assertFreeSpace(dir, SOFTVOICE_PORTABLE_DOWNLOAD_BYTES);
    this.state.total = SOFTVOICE_PORTABLE_DOWNLOAD_BYTES;
    this.state.done = 0;

    const archive = await this.fetchAsset(SOFTVOICE_PORTABLE, partial, signal, 0);
    this.state.detail = '正在解压便携运行时';
    await extract(archive, partial);
    rmSync(archive, { force: true });

    const manifestPath = join(partial, 'portable-manifest.json');
    if (!existsSync(manifestPath)) throw new Error('上游便携包缺少 portable-manifest.json');
    let portable: { runtime?: unknown };
    try {
      portable = JSON.parse(readFileSync(manifestPath, 'utf8')) as { runtime?: unknown };
    } catch {
      throw new Error('上游便携包的 portable-manifest.json 无法解析');
    }
    const portableRuntime = portable.runtime;
    if (!portableRuntime || typeof portableRuntime !== 'object' || Array.isArray(portableRuntime)) {
      throw new Error('上游便携包缺少 runtime 配置');
    }
    const runtime = portableRuntime as Record<string, unknown>;
    const config = softvoicePortableRuntimeConfig(dir, runtime);
    for (const key of ['dll', 'model', 'codec'] as const) {
      const rel = runtimeRelative(dir, config[key], '');
      if (!rel || !existsSync(join(partial, rel))) throw new Error(`便携运行时缺少 ${key}：${String(config[key])}`);
    }
    writeFileSync(join(partial, 'native-runtime.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    writeFileSync(join(partial, 'cortico-softvoice.json'), JSON.stringify({
      id: 'softvoice',
      version: SOFTVOICE_VERSION,
      upstream: 'scarlet20252025-cloud/coopanion-soft-voice',
      source: 'portable',
      fixedVoice: true,
    }, null, 2));
    await this.replaceDir(dir, partial);
  }
}
