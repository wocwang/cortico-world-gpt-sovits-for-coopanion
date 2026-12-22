/**
 * 运行时与权重的下载安装，目录约定见 Cortico `docs/runtimes.md`:
 * - 运行时 `<运行时根>/gpt-sovits/<版本>/<档>/`,下到 `<目录>.partial/`、校验、解压、写 `cortico-runtime.json`,最后整个改名到位;
 * - 权重 `<模型根>/gpt-sovits/pretrained_models/<路径>`,每个文件下到 `.partial` 再改名，大小与 SHA-256 对上才算有。
 * 每个文件的来源按顺序尝试，前一个失败(网络、HTTP 状态、校验)才试下一个。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, rmdirSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Logger } from 'cortico/core/types.ts';
import { MODEL_FILES, NLTK_ASSET, RUNTIME_ASSETS, RUNTIME_VERSION, UPSTREAM_COMMIT, type ModelVersion, type PinnedFile } from './catalog.ts';
import type { Tier } from './config.ts';
import { longPathsEnabled, pathTooLong } from './gpu.ts';
import { pythonInRuntime, runtimePublished, tarBinary, type Platform } from './platform.ts';

export interface JobState {
  phase: 'absent' | 'working' | 'ready' | 'error';
  /** 已下载字节与总字节。 */
  done: number;
  total: number;
  /** 正在做的事或失败原因。 */
  detail: string | null;
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** 是不是目录联接/符号链接：lstat 说是就算，老 Node 把联接当目录报时再用 readlink 兜底。 */
export function isLinkEntry(path: string): boolean {
  try {
    if (lstatSync(path).isSymbolicLink()) return true;
  } catch {
    return false;
  }
  try { readlinkSync(path); return true; } catch { return false; }
}

/**
 * 只删联接本身，绝不递归跟着目标走。
 * Windows 上对目录联接 `unlink` 会 EPERM/EISDIR（有的 Node/Electron 版本直接报「Path is a directory」），
 * 这时退到 `rmdir`——RemoveDirectory 只摘掉重解析点，权重目录原地不动。
 */
export function removeLink(path: string): void {
  try {
    unlinkSync(path);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EISDIR' && code !== 'EBUSY' && code !== 'ENOTEMPTY') throw err;
  }
  rmdirSync(path);
}

/**
 * 删目录但绝不跟着联接走。Windows 上 `rmSync(dir, { recursive: true })` 会进入目录联接
 * (运行时的 `GPT_SoVITS/pretrained_models` 就是指向权重目录的 junction)，把目标里的权重一起删掉。
 * 这里先逐层拆掉联接，再删真实目录。
 */
export function removeTreeSafely(dir: string): void {
  let entries: import('node:fs').Dirent[] = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { /* 目录不存在 */ }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (isLinkEntry(path)) { removeLink(path); continue; }
    if (entry.isDirectory()) removeTreeSafely(path);
  }
  rmSync(dir, { recursive: true, force: true });
}

/** 把一个地址下到 `dest`；`resume` 时从已有字节接着下（魔搭的签名地址会过期，重试拿到的是新签名）。 */
async function fetchTo(url: string, dest: string, onBytes: (n: number) => void, signal: AbortSignal, resume = false): Promise<void> {
  const existing = resume && existsSync(dest) ? statSync(dest).size : 0;
  const res = await fetch(url, {
    signal,
    redirect: 'follow',
    headers: existing > 0 ? { range: `bytes=${existing}-` } : undefined,
  });
  if (!res.ok || !res.body) {
    // 416：服务器认为已经下全了（大小校验交给上层）。
    if (res.status === 416 && existing > 0) return;
    throw new Error(`HTTP ${res.status} ${url}`);
  }
  // 服务器认 Range 才追加；不认就整段重来，别把两个副本拼在一起。
  const append = existing > 0 && res.status === 206;
  if (!append && existing > 0) rmSync(dest, { force: true });
  const counter = new Transform({
    transform(chunk: Buffer, _e, cb) { onBytes(chunk.length); cb(null, chunk); },
  });
  mkdirSync(dirname(dest), { recursive: true });
  await pipeline(
    Readable.fromWeb(res.body as import('node:stream/web').ReadableStream),
    counter,
    createWriteStream(dest, { flags: append ? 'a' : 'w' }),
    { signal },
  );
}

/** 面板/日志里显示来源用的短名：只留主机名，足以区分魔搭 / hf-mirror / GitHub 与加速前缀。 */
export function sourceLabel(url: string): string {
  try { return new URL(url).host; } catch { return url.slice(0, 80); }
}

/** 小于这个体积不值得开分段：探测与合并的开销超过收益。 */
export const MULTIPART_MIN_BYTES = 16 * 1024 * 1024;
/** 默认并发路数。实测魔搭单流 1 MB/s、4 路 2.6 MB/s，8 路收益已经不明显。 */
export const MULTIPART_CONNECTIONS = 4;

/** 探一下服务端认不认 Range：返回资源总字节；不支持（不是 206、没有 Content-Range）返回 null。 */
async function probeRange(url: string, signal: AbortSignal): Promise<number | null> {
  try {
    const res = await fetch(url, { signal, redirect: 'follow', headers: { range: 'bytes=0-0' } });
    const total = /^bytes 0-0\/(\d+)$/i.exec(res.headers.get('content-range') ?? '');
    await res.body?.cancel().catch(() => {});
    return res.status === 206 && total ? Number(total[1]) : null;
  } catch {
    return null;
  }
}

/** 取一个字节区间到 `file`（调用方已确认服务端认 Range）。 */
async function fetchRangePiece(url: string, file: string, from: number, to: number, onBytes: (n: number) => void, signal: AbortSignal): Promise<void> {
  const res = await fetch(url, { signal, redirect: 'follow', headers: { range: `bytes=${from}-${to}` } });
  if (res.status !== 206 || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}（不支持分段）`);
  }
  const counter = new Transform({
    transform(chunk: Buffer, _e, cb) { onBytes(chunk.length); cb(null, chunk); },
  });
  await pipeline(
    Readable.fromWeb(res.body as import('node:stream/web').ReadableStream),
    counter,
    createWriteStream(file),
    { signal },
  );
}

/**
 * 分段并发下载到 `dest`（`start` 之后的部分），按序合并。
 *
 * 返回 false 表示这条路走不通（服务端不认 Range、某一段失败），调用方应退回单流；
 * 只有外部取消才抛出。分片本身在合并前是独立文件，失败时不会污染 `dest` 已有的断点数据。
 */
async function fetchRanges(
  url: string,
  dest: string,
  total: number,
  start: number,
  onBytes: (n: number) => void,
  signal: AbortSignal,
  connections: number,
): Promise<boolean> {
  const remain = total - start;
  if (remain < MULTIPART_MIN_BYTES / 2) return false;
  const size = await probeRange(url, signal);
  if (signal.aborted) return false;
  if (size === null || size !== total) return false;

  const count = Math.max(2, Math.min(connections, Math.ceil(remain / MULTIPART_MIN_BYTES)));
  const per = Math.ceil(remain / count);
  const files = Array.from({ length: count }, (_, i) => `${dest}.chunk${i}`);
  for (const file of files) rmSync(file, { force: true });

  const inner = new AbortController();
  const onAbort = () => inner.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const pieces = files.map((file, i) => {
    const from = start + i * per;
    const to = Math.min(total - 1, from + per - 1);
    return fetchRangePiece(url, file, from, to, onBytes, inner.signal);
  });
  try {
    await Promise.all(pieces);
    mkdirSync(dirname(dest), { recursive: true });
    // 逐段追加：任何时刻 dest 都是「已有字节 + 完整前缀」，中途失败也不破坏续传语义。
    let flags: 'a' | 'w' = start > 0 ? 'a' : 'w';
    for (const file of files) {
      await pipeline(createReadStream(file), createWriteStream(dest, { flags }), { signal });
      flags = 'a';
    }
    return true;
  } catch (err) {
    // Promise.all 会先 reject，其余几段还在写；先 abort 并等它们真正结束，
    // 再让 finally 删分片。否则分片会被占住留在磁盘上，进度也会重复累加。
    inner.abort();
    await Promise.allSettled(pieces);
    if (signal.aborted) throw err;
    return false;
  } finally {
    signal.removeEventListener('abort', onAbort);
    for (const file of files) rmSync(file, { force: true });
  }
}

/** 测速缓存保留 12 小时：链路不会天天变，避免每下一个小文件都探一遍。 */
const SPEED_TTL_MS = 12 * 60 * 60 * 1000;
/**
 * 测速抽样：最多读 2 MiB，并在首字节后至少观察 1.5 秒（已有 64 KiB 即可收尾）。
 * 512 KiB 在 8–10 MB/s 链路上只有几十毫秒，容易被 TTFB/TCP 慢启动带偏；
 * 速率只按「首字节之后」的字节数/时间计算；TTFB 单独记录，排序时按「TTFB + 文件大小 / 带宽」估算总耗时。
 */
const SPEED_SAMPLE_BYTES = 2 * 1024 * 1024;
const SPEED_READ_WINDOW_MS = 1500;
const SPEED_MIN_BYTES = 64 * 1024;
const SPEED_TIMEOUT_MS = 6000;
/** 多来源并行探测的统一截止时间：挂起的来源不阻塞下载启动，超时未探完的按未测出处理。 */
const PROBE_BUDGET_MS = 3000;
/** 探测结果进程内短时缓存：同一 URL（同一并发档位）成功结果 10 分钟内有效，失败/未知结果 60 秒内不重探。 */
const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const PROBE_FAIL_TTL_MS = 60 * 1000;
/** 下载中速率反馈默认值：每 5 秒看一次，连续 2 次低于最佳备选源的 35% 就换源续传。 */
const SLOW_CHECK_MS = 5000;
const SLOW_RATIO = 0.35;
const SLOW_STREAK = 2;

interface ProbeSample { bytes: number; firstAt: number | null; lastAt: number | null; complete: boolean }
interface ProbeResult { ttfbMs: number; rate: number }
interface RankedSource extends ProbeResult { url: string }

const probeCache = new Map<string, ProbeResult & { at: number; ttl: number }>();

const probeKey = (url: string, parts: number): string => `${parts}|${url}`;

function probePart(url: string, from: number, want: number, signal: AbortSignal): Promise<ProbeSample> {
  return (async () => {
    let bytes = 0;
    let firstAt: number | null = null;
    let lastAt: number | null = null;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal.aborted) ctrl.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), SPEED_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { range: `bytes=${from}-${from + want - 1}` } });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        return { bytes: 0, firstAt, lastAt, complete: false };
      }
      const reader = res.body.getReader();
      while (bytes < want) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        const now = performance.now();
        if (firstAt === null) firstAt = now;
        lastAt = now;
        bytes += value.byteLength;
        if (bytes >= SPEED_MIN_BYTES && now - firstAt >= SPEED_READ_WINDOW_MS) break;
      }
      await reader.cancel().catch(() => {});
      return { bytes, firstAt, lastAt, complete: true };
    } catch {
      // 超时/中断：样本不完整，不能当作真实带宽（缓慢滴流几毫秒算出的速率会虚高）。
      return { bytes, firstAt, lastAt, complete: false };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  })();
}

/**
 * 对单个来源测速：返回 TTFB 与「首字节之后的吞吐（字节/毫秒）」。
 * parts > 1 时用多路 Range 并发探测（与实际分段下载一致），否则单连接。
 * 只有所有分片都完整读完采样窗口/数据才采信速率；被截止时间打断或失败的结果记为未知（rate=0）。
 */
async function probeSpeed(
  url: string,
  signal: AbortSignal,
  opts: { parts?: number; totalBytes?: number } = {},
): Promise<ProbeResult> {
  const parts = Math.max(1, Math.min(4, opts.parts ?? 1));
  const total = opts.totalBytes ?? 0;
  const key = probeKey(url, parts);
  const cached = probeCache.get(key);
  if (cached && Date.now() - cached.at <= cached.ttl) return { ttfbMs: cached.ttfbMs, rate: cached.rate };
  if (cached) probeCache.delete(key);
  const perPart = Math.max(64 * 1024, Math.min(Math.floor(SPEED_SAMPLE_BYTES / parts), total > 0 ? Math.floor(total / parts) : SPEED_SAMPLE_BYTES));
  const startedAt = performance.now();
  const samples = await Promise.all(Array.from({ length: parts }, (_, i) => probePart(url, i * perPart, perPart, signal)));
  const active = samples.filter((s) => s.bytes > 0 && s.firstAt !== null && s.lastAt !== null);
  let result: ProbeResult = { ttfbMs: 0, rate: 0 };
  if (active.length > 0 && samples.every((s) => s.complete)) {
    const start = Math.min(...active.map((s) => s.firstAt!));
    const end = Math.max(...active.map((s) => s.lastAt!));
    const bytes = active.reduce((sum, s) => sum + s.bytes, 0);
    result = { ttfbMs: Math.max(0, start - startedAt), rate: bytes / Math.max(1, end - start) };
  }
  if (probeCache.size >= 200) probeCache.clear();
  probeCache.set(key, { ...result, at: Date.now(), ttl: result.rate > 0 ? PROBE_CACHE_TTL_MS : PROBE_FAIL_TTL_MS });
  return result;
}

interface SpeedEntry { score: number; at: number }

const hostOf = (url: string): string => {
  try { return new URL(url).host; } catch { return ''; }
};

/**
 * 按实测速度给来源排序（权重源用）。结果按主机名缓存在内存与 `source-speed.json`，
 * 12 小时内不再重复测速；没测出速度的主机记 0，排在测出速度的主机之后，其余保持原顺序。
 * 全部失败（或都没有缓存）时顺序与 `sources` 完全一致。
 */
export class SourceRanker {
  private readonly entries = new Map<string, SpeedEntry>();

  constructor(private readonly file: string | null) {
    this.load();
  }

  private load(): void {
    if (!this.file) return;
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, SpeedEntry>;
      for (const [host, entry] of Object.entries(data)) {
        if (entry && typeof entry.score === 'number' && typeof entry.at === 'number') this.entries.set(host, entry);
      }
    } catch {
      // 没有缓存或文件坏了：重新测即可。
    }
  }

  private save(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.entries), null, 2));
    } catch {
      // 缓存写不进去不影响下载。
    }
  }

  async order(sources: readonly string[], signal: AbortSignal): Promise<readonly string[]> {
    const now = Date.now();
    const hosts = [...new Set(sources.map(hostOf).filter(Boolean))];
    const first = new Map<string, string>();
    for (const url of sources) {
      const host = hostOf(url);
      if (host && !first.has(host)) first.set(host, url);
    }
    const stale = hosts.filter((host) => {
      const entry = this.entries.get(host);
      return !entry || now - entry.at > SPEED_TTL_MS;
    });
    // 只有一个候选主机时测速没有意义。
    if (hosts.length > 1 && stale.length > 0) {
      const probes = await Promise.all(stale.map((host) => probeSpeed(first.get(host)!, signal)));
      let changed = false;
      stale.forEach((host, i) => {
        const score = probes[i]?.rate ?? 0;
        // 0 只记在内存里：这次会话内不再重测，但不写进缓存，下次启动还给链路一次机会。
        this.entries.set(host, { score, at: Date.now() });
        if (score > 0) changed = true;
      });
      if (changed) this.save();
    }
    return sources
      .map((url, i) => ({ url, i, score: this.entries.get(hostOf(url))?.score ?? 0 }))
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .map((item) => item.url);
  }
}

/**
 * 并行探测全部来源并按「TTFB + 文件大小 / 带宽」估算耗时从短到长排序；
 * 统一截止时间 PROBE_BUDGET_MS，挂起/未响应的来源不阻塞排序与后续下载（按未测出排后）。
 * 多连接阈值与 fetchRanges 一致：大文件探 4 路并发吞吐。
 */
async function rankSources(
  sources: readonly string[],
  signal: AbortSignal,
  opts: { bytes?: number; connections?: number } = {},
): Promise<RankedSource[]> {
  const blank = (url: string): RankedSource => ({ url, ttfbMs: 0, rate: 0 });
  if (sources.length <= 1) return sources.map(blank);
  const bytes = opts.bytes ?? 0;
  const connections = opts.connections ?? 1;
  const parts = connections > 1 && bytes >= MULTIPART_MIN_BYTES ? Math.min(4, connections) : 1;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal.aborted) ctrl.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const deadline = setTimeout(() => ctrl.abort(), PROBE_BUDGET_MS);
  let probes: ProbeResult[];
  try {
    probes = await Promise.all(sources.map((url) => probeSpeed(url, ctrl.signal, { parts, totalBytes: bytes })));
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener('abort', onAbort);
  }
  if (signal.aborted) return sources.map(blank);
  // 排序依据：TTFB + 估计下载耗时；没测出来源排最后并保留清单内原顺序。
  const estBytes = Math.max(bytes, 8 * 1024 * 1024);
  return sources
    .map((url, index) => {
      const p = probes[index] ?? { ttfbMs: 0, rate: 0 };
      const ok = p.rate > 0;
      return { url, ttfbMs: ok ? p.ttfbMs : 0, rate: ok ? p.rate : 0, eta: ok ? p.ttfbMs + estBytes / p.rate : Number.POSITIVE_INFINITY, index };
    })
    .sort((a, b) => a.eta - b.eta || a.index - b.index)
    .map(({ url, ttfbMs, rate }) => ({ url, ttfbMs, rate }));
}

/**
 * 下载前对候选来源并行测速：能连通的按「TTFB + 大小 / 带宽」从快到慢排，
 * 连不上的保持原顺序排在后面；只有一个来源、全部测不出或已取消时保持清单原顺序。
 */
export async function orderSourcesBySpeed(
  sources: readonly string[],
  signal: AbortSignal,
  opts: { bytes?: number; connections?: number } = {},
): Promise<readonly string[]> {
  if (sources.length <= 1) return sources;
  return (await rankSources(sources, signal, opts)).map((s) => s.url);
}

/**
 * 按顺序试来源，直到下下来的文件大小与 SHA-256 都对。
 *
 * 多个来源时先并行测速（统一截止时间，挂起源不阻塞），按「TTFB + 文件大小 / 带宽」选期望耗时最短的；
 * 失败再按排序顺序回落。续传下载期间还有速率反馈：当前源持续明显慢于备选源时中止并换源续传。
 * 大文件（运行时 1–4 GB）在国内常见两种死法：
 * 1. 魔搭返回的是带 `auth_key` 的临时地址，下到一半签名过期 → 连接断在 99%；
 * 2. 家宽掉线几秒。
 * 所以每个来源先重试 `attempts` 次，**保留已下字节**、下一轮带 `Range` 续传；
 * 只有校验失败（内容坏了）才删掉重来。
 */
export async function fetchVerified(
  sources: readonly string[],
  dest: string,
  bytes: number,
  sha256: string,
  progress: (n: number) => void,
  signal: AbortSignal,
  opts: {
    resume?: boolean; attempts?: number; connections?: number;
    onStart?: (size: number) => void; onSource?: (url: string) => void; rank?: boolean;
    /** 下载中速率反馈切换（单测可调小三项）；传 false 关闭。 */
    feedback?: false | { checkMs?: number; streak?: number; ratio?: number };
  } = {},
): Promise<void> {
  const { resume = false, attempts = 3, connections = MULTIPART_CONNECTIONS, onStart, onSource, rank = true } = opts;
  const feedback = opts.feedback === false ? null : {
    checkMs: opts.feedback?.checkMs ?? SLOW_CHECK_MS,
    streak: opts.feedback?.streak ?? SLOW_STREAK,
    ratio: opts.feedback?.ratio ?? SLOW_RATIO,
  };
  const errors: string[] = [];
  // 下载前择优：多来源并行测速，按期望耗时排序；rank=false 时沿用调用方顺序（权重走 SourceRanker 缓存）。
  const plan: RankedSource[] = rank
    ? await rankSources(sources, signal, { bytes, connections })
    : sources.map((url) => ({ url, ttfbMs: 0, rate: 0 }));
  if (signal.aborted) {
    const err = new Error('下载已取消');
    err.name = 'AbortError';
    throw err;
  }
  for (let si = 0; si < plan.length; si += 1) {
    const { url } = plan[si];
    const altRates = plan.slice(si + 1).map((p) => p.rate).filter((r) => r > 0);
    const bestAltRate = altRates.length ? Math.max(...altRates) : 0;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let got = 0;
      let slowSwitch = false;
      const attemptCtrl = new AbortController();
      const onOuterAbort = () => attemptCtrl.abort();
      if (signal.aborted) attemptCtrl.abort();
      signal.addEventListener('abort', onOuterAbort, { once: true });
      let watchdog: ReturnType<typeof setInterval> | null = null;
      if (feedback && resume && bestAltRate > 0) {
        let lastBytes = 0;
        let lastAt = performance.now();
        let slowStreak = 0;
        watchdog = setInterval(() => {
          const now = performance.now();
          const recentRate = (got - lastBytes) / Math.max(1, now - lastAt);
          lastBytes = got;
          lastAt = now;
          slowStreak = recentRate < bestAltRate * feedback.ratio ? slowStreak + 1 : 0;
          if (slowStreak >= feedback.streak && !attemptCtrl.signal.aborted) {
            slowSwitch = true;
            attemptCtrl.abort();
          }
        }, feedback.checkMs);
        watchdog.unref?.();
      }
      try {
        onSource?.(url);
        const start = resume && existsSync(dest) ? statSync(dest).size : 0;
        onStart?.(start);
        const report = (n: number) => { got += n; progress(n); };
        // 大文件先试 4 路分段；服务端不认 Range 或某段失败就退回单流，校验与续传语义不变。
        let fetched = false;
        if (connections > 1 && bytes >= MULTIPART_MIN_BYTES) {
          fetched = await fetchRanges(url, dest, bytes, start, report, attemptCtrl.signal, connections);
          if (!fetched) onStart?.(resume && existsSync(dest) ? statSync(dest).size : 0);
        }
        if (!fetched) await fetchTo(url, dest, report, attemptCtrl.signal, resume);
        if (watchdog) { clearInterval(watchdog); watchdog = null; }
        const size = statSync(dest).size;
        if (bytes && size !== bytes) throw new Error(`大小 ${size},应为 ${bytes}`);
        if (sha256 && await sha256File(dest) !== sha256) {
          // 内容不对，续传也没意义：删掉再来。
          rmSync(dest, { force: true });
          throw new Error('SHA-256 不符');
        }
        return;
      } catch (err) {
        if (signal.aborted) throw err;
        if (slowSwitch) {
          errors.push(`${url}: 下载速度持续低于备选来源，切换下一来源`);
          break;
        }
        if (!resume) {
          progress(-got);
          rmSync(dest, { force: true });
        }
        errors.push(`${url}${attempt > 1 ? `（第 ${attempt} 次）` : ''}: ${err instanceof Error ? err.message : String(err)}`);
        // 续传模式下保留已下字节，下一轮从断点continue；非续传模式已经清干净了。
        if (!resume) break;
      } finally {
        if (watchdog) clearInterval(watchdog);
        signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }
  throw new Error(errors.slice(-6).join('\n') || '没有下载来源');
}

/** 下载前看一眼目标盘的剩余空间：运行时要「下载 + 解压」双份余量。 */
export function assertFreeSpace(dir: string, needBytes: number): void {
  try {
    const stats = statfsSync(dir);
    const free = Number(stats.bavail) * Number(stats.bsize);
    const need = Math.ceil(needBytes * 2.2) + 512 * 1024 * 1024;
    if (free < need) {
      const gb = (n: number): string => (n / 1024 ** 3).toFixed(1);
      throw new Error(`磁盘空间不足：还要约 ${gb(need)} GB（下载 + 解压），目标盘只剩 ${gb(free)} GB`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('磁盘空间不足')) throw err;
    // 盘符读不到统计（网络盘、权限）就当没问题，交给下载自己报错。
  }
}

/**
 * ROCm 运行时的路径预检。hipBLASLt 的 TensileLibrary 文件名让绝对路径达到 272 字符，
 * 系统没开长路径时进程会在第一个线性层直接 `0xC0000005`（安装期则是 pip 的 OSError）。
 * Cortico 不改系统策略，所以这里只拒绝安装、把开关命令交给操作者；换短路径也行。
 */
export function rocmPathProblem(installDir: string, longPaths: boolean | null): string | null {
  if (!pathTooLong(installDir)) return null;
  if (longPaths === true) return null;
  const reason = longPaths === false ? '系统没有开启长路径支持' : '读不到长路径开关，请先确认已开启';
  return [
    `安装路径太长（${installDir.length} 字符）：ROCm 内核库的文件名会超过 Windows 的 260 字符上限，${reason}。`,
    '两条路：把 Coopanion 装到更短的目录，或由你自己开启长路径后重试：',
    'reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem" /v LongPathsEnabled /t REG_DWORD /d 1 /f',
    '改完建议重启系统。插件不会自己改注册表。',
  ].join('\n');
}

/** 装 ROCm 档前调用；路径超限且开关没开时抛出带解决步骤的错误。长路径是 Windows 的限制，别的平台不用查。 */
export async function assertRocmPaths(dir: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const problem = rocmPathProblem(dir, await longPathsEnabled());
  if (problem) throw new Error(problem);
}

/** Windows 10 起自带 bsdtar,能解 zip;PATH 上靠前的 Git tar 不认 zip,所以写全路径。macOS 用系统自带的 /usr/bin/tar。 */
export function extract(archive: string, into: string): Promise<void> {
  const tar = tarBinary();
  return new Promise((done, fail) => {
    const child = spawn(tar, ['-xf', archive, '-C', into], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') fail(new Error(`系统里找不到 ${tar}（Windows 10 1803 起自带 tar，macOS 用系统自带的 /usr/bin/tar）；请升级系统或改用「自备运行时目录」`));
      else fail(err);
    });
    child.on('close', (code) => (code === 0 ? done() : fail(new Error(`tar 退出码 ${code}: ${err.trim().slice(0, 300)}`))));
  });
}

/** 一件安装任务的进度与取消。 */
export abstract class Job {
  protected state: JobState = { phase: 'absent', done: 0, total: 0, detail: null };
  private running: Promise<void> | null = null;
  private abort: AbortController | null = null;

  protected abstract present(): boolean;
  protected abstract work(signal: AbortSignal): Promise<void>;

  status(): JobState {
    let state: JobState;
    if (this.running) state = { ...this.state };
    else if (this.present()) state = { phase: 'ready', done: 0, total: 0, detail: null };
    else state = { ...this.state, phase: this.state.phase === 'error' ? 'error' : 'absent' };
    // 多来源重试/续传时 done 可能短暂超过 total；进度条永远不要显示 114%。
    if (state.total > 0) state.done = Math.max(0, Math.min(state.total, state.done));
    return state;
  }

  /**
   * 开始安装。已经装好时默认直接返回：面板在 ready 状态下仍可能露出按钮，
   * 用户再点一次不应该把几 GB 的运行时重下一遍。只有「重新下载并替换」才传 `force`。
   */
  install(force = false): Promise<void> {
    if (this.running) return this.running;
    if (!force && this.present()) return Promise.resolve();
    this.abort = new AbortController();
    this.state = { phase: 'working', done: 0, total: 0, detail: null };
    this.running = this.work(this.abort.signal)
      .then(() => { this.state = { phase: 'ready', done: this.state.total, total: this.state.total, detail: null }; })
      .catch((err: unknown) => {
        this.state = { ...this.state, phase: 'error', detail: this.abort?.signal.aborted ? '已取消' : err instanceof Error ? err.message : String(err) };
      })
      .finally(() => { this.running = null; this.abort = null; });
    return this.running;
  }

  cancel(): void {
    this.abort?.abort();
  }
}

/** 一档运行时;`dir()` 下有 `runtime/python.exe`（macOS 是 `runtime/bin/python3`）与 `api_v2.py` 才算装好。 */
export class RuntimeJob extends Job {
  constructor(
    private readonly root: () => string,
    private readonly tier: () => Tier,
    /** 替换目录前调用：Windows 上推理服务开着会锁住 runtime/，必须先停服。 */
    private readonly beforeReplace: () => Promise<void> = async () => {},
  ) { super(); }

  dir(): string {
    return join(this.root(), 'gpt-sovits', RUNTIME_VERSION, this.tier());
  }

  /** 这个平台这一档有没有发布包：内置运行时包都是 win-x64，macOS 只能填「自备运行时目录」。 */
  published(): boolean {
    return runtimePublished(RUNTIME_ASSETS[this.tier()].bytes);
  }

  bytes(): number {
    return RUNTIME_ASSETS[this.tier()].bytes;
  }

  protected present(): boolean {
    return isRuntimeDir(this.dir());
  }

  protected async work(signal: AbortSignal): Promise<void> {
    const asset = RUNTIME_ASSETS[this.tier()];
    if (process.platform !== 'win32') throw new Error('内置运行时包只有 Windows 版；请在配置里填写「自备运行时目录」（含 runtime/ 与 api_v2.py 的 GPT-SoVITS 目录）');
    if (!asset.bytes) throw new Error('这一档还没有发布运行时包');
    const dir = this.dir();
    const partial = `${dir}.partial`;
    // 先把上一轮留下的半成品清掉（下载的是压缩包本身，不跨次续传）。
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    // ROCm 的库文件名会撞 260 字符上限；装完才发现就白下几个 GB。
    if (this.tier() === 'rocm') await assertRocmPaths(dir);
    // 空间不够时，下载到 100% 才会在解压那一步炸——先看盘，直接说清楚。
    assertFreeSpace(dir, asset.bytes);
    const archive = join(partial, asset.file);
    this.state.total = asset.bytes;
    this.state.detail = asset.file;
    const progress = (n: number) => { this.state.done = Math.max(0, this.state.done + n); };
    const onStart = (size: number) => { this.state.done = size; };
    const onSource = (url: string) => { this.state.detail = `${asset.file} · 来源 ${sourceLabel(url)}`; };
    try {
      await fetchVerified(asset.sources, archive, asset.bytes, asset.sha256, progress, signal, { resume: true, onStart, onSource });
    } catch (whole) {
      if (!asset.parts?.length || signal.aborted) throw whole;
      await this.fetchParts(asset.parts, archive, asset.sha256, progress, signal, onStart);
    }
    this.state.detail = '正在解压';
    await extract(archive, partial);
    rmSync(archive, { force: true });
    if (!isRuntimeDir(partial)) {
      throw new Error('压缩包解压后没有 runtime/python.exe，疑似下载或解压不完整；请重试，仍失败可换用「自备运行时目录」');
    }
    writeFileSync(join(partial, 'cortico-runtime.json'), JSON.stringify({ id: 'gpt-sovits', version: RUNTIME_VERSION, upstream: UPSTREAM_COMMIT, tier: this.tier() }, null, 2));
    this.state.detail = '正在替换运行时目录';
    // 下载/解压期间服务可以继续用；真正替换前再停，减少中断时间。
    await this.beforeReplace();
    let stale: string | null = null;
    try {
      try {
        removeTreeSafely(dir);
      } catch {
        // 旧目录里有删不掉的东西（多半是被占用的目录联接）：改名不需要删除权限，先整个挪开，装完再清。
        if (existsSync(dir)) {
          stale = `${dir}.old-${Date.now()}`;
          renameSync(dir, stale);
        }
      }
      renameSync(partial, dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EBUSY') {
        throw new Error('替换运行时目录失败：推理服务还在占用文件。请先在「语音」页停止推理服务；如果已经停止，检查任务管理器里是否还有 python.exe 占用 runtime 目录。');
      }
      throw err;
    }
    if (stale) {
      try { removeTreeSafely(stale); } catch { /* 清不掉就留着，不影响这次安装 */ }
    }
  }

  /** 分片逐个下完拼回整包，再校验整包的 SHA-256；每个分片也支持续传。 */
  private async fetchParts(
    parts: NonNullable<(typeof RUNTIME_ASSETS)[Tier]['parts']>,
    archive: string,
    sha256: string,
    progress: (n: number) => void,
    signal: AbortSignal,
    onStart: (size: number) => void,
  ): Promise<void> {
    this.state.done = 0;
    rmSync(archive, { force: true });
    for (const [i, part] of parts.entries()) {
      const file = `${archive}.part${i + 1}`;
      const label = archive.split(/[\\/]/).pop() ?? '运行时包';
      await fetchVerified(part.sources, file, part.bytes, '', progress, signal, {
        resume: true,
        onStart,
        onSource: (url) => { this.state.detail = `${label} 分片 ${i + 1} · 来源 ${sourceLabel(url)}`; },
      });
      await pipeline(createReadStream(file), createWriteStream(archive, { flags: 'a' }));
      rmSync(file, { force: true });
    }
    if (await sha256File(archive) !== sha256) throw new Error('拼回的运行时包 SHA-256 不符');
  }
}

export const isRuntimeDir = (dir: string, platform: Platform = process.platform): boolean =>
  existsSync(pythonInRuntime(dir, platform)) && existsSync(join(dir, 'api_v2.py'));

/** 一个模型版本要的权重文件，放在 `dir()` 下；选中官模预设时再加它那两份。 */
export class WeightsJob extends Job {
  private ranker: SourceRanker | null = null;

  constructor(
    private readonly root: () => string,
    private readonly version: () => ModelVersion,
    /** 当前选中预设的官模权重；没有官模就是空数组。 */
    private readonly official: () => readonly PinnedFile[],
    /** 测速缓存放哪（数据目录）；不给就不测速、按清单顺序下。 */
    private readonly cacheDir: (() => string) | null = null,
  ) { super(); }

  dir(): string {
    return join(this.root(), 'gpt-sovits', 'pretrained_models');
  }

  /** 这一版要的文件；版本 key 意外不认时退回空表，别让 `.every`/展开抛异常把 World 拖死。 */
  private files(): readonly PinnedFile[] {
    return MODEL_FILES[this.version()] ?? [];
  }

  /** 还缺的文件。 */
  missing(): PinnedFile[] {
    return [...this.files(), ...this.official()].filter((f) => !this.has(f));
  }

  /** 还要下载的字节数。 */
  bytes(): number {
    return this.missing().reduce((n, f) => n + f.bytes, 0);
  }

  /** 底模齐了就能起服务；官模权重没下完时先用底模，不影响出声。空表（版本 key 不认）不算就绪。 */
  baseReady(): boolean {
    const files = this.files();
    return files.length > 0 && files.every((f) => this.has(f));
  }

  private has(f: PinnedFile): boolean {
    const path = join(this.dir(), f.path);
    return existsSync(path) && (!f.bytes || statSync(path).size === f.bytes);
  }

  protected present(): boolean {
    return this.missing().length === 0;
  }

  protected async work(signal: AbortSignal): Promise<void> {
    const todo = this.missing();
    this.state.total = todo.reduce((n, f) => n + f.bytes, 0);
    assertFreeSpace(this.dir(), this.state.total);
    // 权重有多家来源（魔搭 / hf-mirror / 官方 HF），按实测速度择优；测速结果带 12 小时缓存。
    if (this.cacheDir && !this.ranker) this.ranker = new SourceRanker(join(this.cacheDir(), 'source-speed.json'));
    for (const f of todo) {
      this.state.detail = f.path;
      const sources = this.ranker ? await this.ranker.order(f.sources, signal) : f.sources;
      const dest = join(this.dir(), f.path);
      const partial = `${dest}.partial`;
      const base = this.state.done;
      await fetchVerified(sources, partial, f.bytes, f.sha256, (n) => { this.state.done += n; }, signal, {
        resume: true,
        rank: false, // 已由 SourceRanker 按主机测速排序（带 12 小时缓存），不重复探测
        onStart: (size) => { this.state.done = base + size; },
        onSource: (url) => { this.state.detail = `${f.path} · 来源 ${sourceLabel(url)}`; },
      });
      renameSync(partial, dest);
    }
  }
}

/**
 * g2p_en 处理英文单词时要的两份资源。ROCm 运行包曾经一份都没有（CPU 包有全套），
 * 中文里夹一个英文词就整句失败。
 */
const NLTK_REQUIRED: ReadonlyArray<readonly [string, string]> = [
  ['corpora', 'cmudict'],
  ['taggers', 'averaged_perceptron_tagger_eng'],
];

/** 目录里缺哪些语料（返回 `kind/name` 列表，空表示齐了）。 */
export function missingNltkResources(root: string): string[] {
  return NLTK_REQUIRED.filter(([kind, name]) => !existsSync(join(root, kind, name))).map(([kind, name]) => `${kind}/${name}`);
}

/** 运行时自带语料且齐全——不满就当作「缺」，因为缺一份和缺全部对 g2p_en 是一样的。 */
export function hasNltkData(runtimeDir: string): boolean {
  return missingNltkResources(join(runtimeDir, 'runtime', 'nltk_data')).length === 0;
}

/**
 * 把语料复制进运行时目录，已存在的文件不覆盖（运行包自带的优先）。返回复制的文件数。
 * 之所以要复制：上游 `tools/portable_runtime.py` 在 `activate()` 里把 `NLTK_DATA` **硬赋值**成
 * `<运行时>/runtime/nltk_data`，插件通过环境变量指过去的目录会被覆盖——只补到数据目录等于没补
 * （0.6.3–0.6.6 的 ROCm 档就是这样：补了、变量也设了，一句英文学名照样整句失败）。
 */
export function mirrorNltkData(from: string, to: string): number {
  let copied = 0;
  const walk = (src: string, dest: string): void => {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const source = join(src, entry.name);
      const target = join(dest, entry.name);
      if (entry.isDirectory()) walk(source, target);
      else if (entry.isFile() && !existsSync(target)) {
        copyFileSync(source, target);
        copied += 1;
      }
    }
  };
  walk(from, to);
  return copied;
}

/**
 * 缺 NLTK 语料时下一份补齐包到 `dataDir/nltk_data`，并**同步进运行时目录**
 * （`<runtime>/runtime/nltk_data`，即运行时自己硬指的那个位置）。
 * 只影响「台词里夹英文」的句子；任何一步失败只记日志，不拦启动。
 */
export async function ensureNltkData(runtimeDir: string, dataDir: string, log: Logger): Promise<string | null> {
  const bundled = join(runtimeDir, 'runtime', 'nltk_data');
  if (missingNltkResources(bundled).length === 0) return null;

  const dir = join(dataDir, 'nltk_data');
  if (missingNltkResources(dir).length > 0) {
    const zip = join(dataDir, NLTK_ASSET.path);
    try {
      mkdirSync(dataDir, { recursive: true });
      await fetchVerified(NLTK_ASSET.sources, zip, NLTK_ASSET.bytes, NLTK_ASSET.sha256, () => {}, new AbortController().signal);
      await extract(zip, dataDir);
      rmSync(zip, { force: true });
      if (missingNltkResources(dir).length > 0) throw new Error('补齐包里语料不全');
      log.info('已补齐 NLTK 语料（cmudict / averaged_perceptron_tagger_eng）', { dir });
    } catch (err) {
      rmSync(zip, { force: true });
      log.warn('NLTK 语料没下成，含英文的台词可能合成失败', { err: String(err) });
      return null;
    }
  }

  try {
    const copied = mirrorNltkData(dir, bundled);
    log.info('已把 NLTK 语料同步进运行时（运行时会把 NLTK_DATA 指回这里）', { into: bundled, files: copied });
  } catch (err) {
    log.warn('NLTK 语料没能同步进运行时目录，含英文的台词可能仍会失败', { err: String(err) });
  }
  return dir;
}
