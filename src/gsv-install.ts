/**
 * gsv.cpp 一键包的下载与安装（实验后端）。
 * 与运行时包同一套规矩：下到 `<目录>.partial/`、校验 SHA-256、解压、检查布局，最后整体改名到位。
 * 国内来源优先 hf-mirror；官方 Hugging Face 兜底。
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GSV_ASSET, GSV_EXTRACT_BYTES, GSV_VERSION } from './catalog.ts';
import { inspectGsvDir } from './gsv-cpp.ts';
import { assertFreeSpace, extract, fetchVerified, removeTreeSafely, sourceLabel, Job } from './install.ts';

export class GsvJob extends Job {
  constructor(
    private readonly root: () => string,
    /** 替换目录前调用：Windows 上服务开着会锁住 exe 与模型文件。 */
    private readonly beforeReplace: () => Promise<void> = async () => {},
  ) { super(); }

  dir(): string {
    return join(this.root(), 'gsv-cpp', GSV_VERSION);
  }

  bytes(): number {
    return GSV_ASSET.bytes;
  }

  protected present(): boolean {
    return inspectGsvDir(this.dir()).ok;
  }

  protected async work(signal: AbortSignal): Promise<void> {
    if (process.platform !== 'win32') throw new Error('gsv.cpp 一键包目前只有 Windows x64 版；其他平台请改用「已有服务地址」');
    const dir = this.dir();
    const partial = `${dir}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    // 下载 + 解压双份余量；只按下包体积检查会在解压那一步才报空间不足。
    assertFreeSpace(dir, GSV_ASSET.bytes + GSV_EXTRACT_BYTES);
    const archive = join(partial, GSV_ASSET.path);
    this.state.total = GSV_ASSET.bytes;
    this.state.detail = GSV_ASSET.path;
    const progress = (n: number) => { this.state.done = Math.max(0, this.state.done + n); };
    const onStart = (size: number) => { this.state.done = size; };
    const onSource = (url: string) => { this.state.detail = `${GSV_ASSET.path} · 来源 ${sourceLabel(url)}`; };
    await fetchVerified(GSV_ASSET.sources, archive, GSV_ASSET.bytes, GSV_ASSET.sha256, progress, signal, {
      resume: true,
      onStart,
      onSource,
    });
    this.state.detail = '正在解压';
    await extract(archive, partial);
    rmSync(archive, { force: true });
    const report = inspectGsvDir(partial);
    if (!report.ok) {
      throw new Error(`解压后没有找到完整的 gsv.cpp（${report.problem ?? '缺文件'}）；可改用「选择目录」手动指定`);
    }
    writeFileSync(join(partial, 'cortico-gsv.json'), JSON.stringify({
      id: 'gsv-cpp',
      version: GSV_VERSION,
      upstream: 'KakaruHayate/GSV.CPP',
    }, null, 2));
    this.state.detail = '正在替换 gsv.cpp 目录';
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
        throw new Error('替换 gsv.cpp 目录失败：推理服务还在占用文件。请先停止推理服务再试一次。');
      }
      throw err;
    }
    if (stale) {
      try { removeTreeSafely(stale); } catch { /* 清不掉就留着，不影响这次安装 */ }
    }
  }
}
