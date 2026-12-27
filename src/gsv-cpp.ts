/**
 * gsv.cpp（ggml/Vulkan 版 GPT-SoVITS V5）后端：
 * - `inspectGsvDir` 探测一键包目录，不执行任何东西；
 * - `GsvCppServer` 起「文本前端 sidecar + gsv_server」两个进程，或只连已有服务；
 * - `gsvTtsBody` / `gsvSynthesize` 把本插件的一句合成翻译成 gsv.cpp 的 /tts 请求。
 *
 * 该引擎只支持 V5（v5turbo / v5dev），没有训练、ASR、降噪；本模块不碰 PyTorch 链路。
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'cortico/core/types.ts';
import { extract } from './install.ts';
import { freePort, type ServerState } from './server.ts';
import { pcmChunks, type PcmChunk, type SynthRequest } from './synth.ts';

export interface GsvReport {
  root: string;
  ok: boolean;
  exe: string | null;
  /** 含 `*.gguf` 的目录。 */
  models: string | null;
  python: string | null;
  sidecar: string | null;
  problem: string | null;
  /** 面板上「查过哪些路径」用。 */
  searched: string[];
}

export interface GsvServerState extends ServerState {
  /** true = 连的是用户自己启动的服务，插件没起进程。 */
  external: boolean;
  /** 本插件启动时传给 gsv_server 的 --device（vulkan / vulkan:N / cpu）；外部服务为 null。 */
  device?: string | null;
}

export interface GsvDeviceInfo {
  index: number;
  name: string;
}

/** 解析 `gsv_server --list-devices` 输出中的 GPU 行（`#0 GPU Vulkan0 NVIDIA ... (7.2/7.9 GiB free)`）；忽略 CPU 行。 */
export function parseGsvDevices(output: string): GsvDeviceInfo[] {
  const out: GsvDeviceInfo[] = [];
  for (const raw of String(output ?? '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^#\s+/, '');
    const m = /^#(\d+)\s+GPU\s+\S+\s+(.+)$/.exec(line);
    if (!m) continue;
    const index = Number(m[1]);
    const name = m[2]!.replace(/\s*\([^()]*\bGiB\b[^()]*\)\s*$/i, '').trim();
    if (Number.isInteger(index) && name && !out.some((d) => d.index === index)) out.push({ index, name });
  }
  return out;
}

/** 把配置里的 gsv 设备值归一：cpu / vulkan / vulkan:N（允许数字或 vulkan:N）。 */
export function normalizeGsvDevice(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === 'cpu') return 'cpu';
  const m = /^(?:vulkan:)?(\d+)$/.exec(raw);
  if (m) return `vulkan:${m[1]}`;
  return 'vulkan';
}

/**
 * 本次启动实际使用的 gsv 设备：外部服务或未启动返回 null；`vulkan`（自动）按 gsv.cpp 规则
 * 落到第一个 Vulkan GPU（解析为 `vulkan:0`），设备列表还没探测到时退回 `vulkan`；
 * `cpu` / `vulkan:N` 原样返回。
 */
export function resolveGsvActualDevice(
  selected: string | null | undefined,
  devices: readonly GsvDeviceInfo[],
  external = false,
): string | null {
  if (external) return null;
  const raw = String(selected ?? '').trim();
  if (!raw) return null;
  const device = normalizeGsvDevice(raw);
  if (device !== 'vulkan') return device;
  const first = devices.find((d) => d.index === 0) ?? devices[0];
  return first ? `vulkan:${first.index}` : device;
}

const isFile = (path: string): boolean => {
  try { return statSync(path).isFile(); } catch { return false; }
};

const isDir = (path: string): boolean => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

const hasGguf = (dir: string): boolean => {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.gguf'));
  } catch {
    return false;
  }
};

const exeName = (): string => (process.platform === 'win32' ? 'gsv_server.exe' : 'gsv_server');
const pyName = (): string => (process.platform === 'win32' ? 'python.exe' : 'python3');

/**
 * 一键包 V5 推理必须带的模型角色。只按前缀匹配，不锁死量化档位：
 * 自定义构建常见 `gsv-ar-f16.gguf` 这类文件名，但缺任何一个角色都起不来。
 */
const REQUIRED_MODEL_ROLES: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'gsv-ar-*.gguf', re: /^gsv-ar-.*\.gguf$/i },
  { label: 'gsv-cond-*.gguf', re: /^gsv-(?:v5dev-)?cond-.*\.gguf$/i },
  { label: 'gsv-dit-*.gguf', re: /^gsv-(?:v5dev-)?dit-.*\.gguf$/i },
  { label: 'gsv-hubert-*.gguf', re: /^gsv-hubert-.*\.gguf$/i },
  { label: 'gsv-refcode*.gguf', re: /^gsv-(?:v5dev-)?refcode.*\.gguf$/i },
  { label: 'gsv-vocoder-*.gguf', re: /^gsv-vocoder-.*\.gguf$/i },
  { label: 'gsv-bert-*.gguf', re: /^gsv-bert-.*\.gguf$/i },
];

/** 返回 models 目录里缺失的模型角色；目录读不了时按全缺处理。 */
export function missingGsvModels(modelsDir: string): string[] {
  let files: string[] = [];
  try {
    files = readdirSync(modelsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    return REQUIRED_MODEL_ROLES.map((role) => role.label);
  }
  return REQUIRED_MODEL_ROLES
    .filter((role) => !files.some((name) => role.re.test(name)))
    .map((role) => role.label);
}

/** 去重后按顺序探测；只看一层子目录，避免在超大目录上递归。 */
function probeDirs(root: string): string[] {
  const dirs = [
    root,
    join(root, 'bin'),
    join(root, 'gsv', 'bin'),
    join(root, 'runtime'),
    join(root, 'runtime', 'gsv'),
    join(root, 'runtime', 'gsv', 'bin'),
  ];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(join(root, entry.name));
    }
  } catch { /* 目录不存在时只留上面几个 */ }
  return [...new Set(dirs)];
}

/**
 * 探测 gsv.cpp 一键包（或手动构建）的目录布局。
 * 不执行 exe、不读模型内容，只做文件存在性检查；面板每次刷新都能安全调用。
 */
export function inspectGsvDir(input: string): GsvReport {
  const root = input.trim();
  const searched = root && isDir(root) ? probeDirs(root) : [];
  const exe = searched.map((dir) => join(dir, exeName())).find(isFile) ?? null;
  const modelCandidates = [
    join(root, 'models'),
    join(root, 'gsv', 'models'),
    join(root, 'runtime', 'models'),
    join(root, 'runtime', 'gsv', 'models'),
    ...(exe ? [join(join(exe, '..'), 'models')] : []),
    root,
    ...searched.map((dir) => join(dir, 'models')),
  ];
  // 多个候选目录时优先选模型齐全的那个；全都不齐就取第一个，把缺的文件列出来。
  const modelDirs = modelCandidates.filter((dir) => isDir(dir) && hasGguf(dir));
  let models: string | null = null;
  let missingModels: string[] = [];
  for (const dir of modelDirs) {
    const lack = missingGsvModels(dir);
    if (!lack.length) { models = dir; missingModels = []; break; }
    if (!models) { models = dir; missingModels = lack; }
  }
  const pythonCandidates = [
    ...searched.flatMap((dir) => [join(dir, 'python', pyName()), join(dir, 'runtime', 'python', pyName()), join(dir, pyName())]),
    join(root, 'python', pyName()),
    join(root, 'runtime', 'python', pyName()),
    join(root, 'python_embeded', pyName()),
    join(root, 'python_embedded', pyName()),
    join(root, 'runtime', 'python_embeded', pyName()),
    join(root, 'runtime', pyName()),
    join(root, 'runtime', 'bin', 'python3'),
  ];
  const python = pythonCandidates.find(isFile) ?? null;
  const sidecarCandidates = [
    ...searched.map((dir) => join(dir, 'tools', 'text_sidecar.py')),
    ...searched.map((dir) => join(dir, 'frontend', 'text_sidecar.py')),
    join(root, 'runtime', 'frontend', 'text_sidecar.py'),
    join(root, 'runtime', 'frontend', 'tools', 'text_sidecar.py'),
    join(root, 'tools', 'text_sidecar.py'),
    join(root, 'frontend', 'text_sidecar.py'),
    ...(exe ? [join(join(exe, '..'), 'tools', 'text_sidecar.py')] : []),
  ];
  const sidecar = sidecarCandidates.find(isFile) ?? null;

  if (!root) {
    return { root, ok: false, exe: null, models: null, python: null, sidecar: null, problem: '还没填 gsv.cpp 目录', searched };
  }
  if (!isDir(root)) {
    return { root, ok: false, exe: null, models: null, python: null, sidecar: null, problem: `目录不存在：${root}`, searched };
  }

  const missing: string[] = [];
  if (!exe) missing.push('gsv_server');
  if (!models) missing.push('models（*.gguf）');
  else if (missingModels.length) missing.push(`模型 ${missingModels.join('、')}`);
  if (!python) missing.push('Python');
  if (!sidecar) missing.push('文本前端 tools/text_sidecar.py');
  return {
    root,
    ok: missing.length === 0,
    exe,
    models,
    python,
    sidecar,
    problem: missing.length ? `没找到 ${missing.join('、')}；请解压完整的 gsv.cpp 一键包，或改填已有服务地址` : null,
    searched,
  };
}

/** `gsv_server --help` 的输出；超时或失败按空串处理（调用方会退回默认参数）。 */
export function probeGsvHelp(exe: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(exe, ['--help'], { windowsHide: true, timeout: 3000 }, (err, stdout, stderr) => {
      resolve(err && !stdout && !stderr ? '' : `${stdout}${stderr}`);
    });
  });
}

/** 同步列出 gsv.cpp 可用 Vulkan 设备（`gsv_server --list-devices`）；失败返回空数组。 */
export function listGsvDevicesSync(exe: string, timeoutMs = 8000): GsvDeviceInfo[] {
  try {
    const out = execFileSync(exe, ['--list-devices'], { windowsHide: true, timeout: timeoutMs, encoding: 'utf8' });
    return parseGsvDevices(String(out ?? ''));
  } catch (err) {
    const stdout = (err as { stdout?: unknown }).stdout;
    return typeof stdout === 'string' ? parseGsvDevices(stdout) : [];
  }
}

/** 异步列出 gsv.cpp 可用 Vulkan 设备；失败返回空数组。 */
export function listGsvDevices(exe: string, timeoutMs = 8000): Promise<GsvDeviceInfo[]> {
  return new Promise((resolve) => {
    execFile(exe, ['--list-devices'], { windowsHide: true, timeout: timeoutMs, encoding: 'utf8' }, (err, stdout) => {
      if (err && !stdout) { resolve([]); return; }
      resolve(parseGsvDevices(String(stdout ?? '')));
    });
  });
}

/** 从 `--help` 里挑一个可用的参数名；没有就返回默认值。 */
export function pickFlag(help: string, flags: readonly string[], fallback: string): string {
  return flags.find((flag) => help.includes(flag)) ?? fallback;
}

export function portOpen(port: number, host = '127.0.0.1', timeout = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    const done = (open: boolean) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** gsv.cpp 的文本前端默认端口（上游 README 的 sidecar 就是 9882）。 */
export const GSV_SIDECAR_PORT = 9882;

/** pyopenjtalk 的日语词典目录名；上游一键包没带，第一次用日语会从 GitHub 下载 22.6 MB。 */
export const JTALK_DICT_NAME = 'open_jtalk_dic_utf_8-1.11';

export function jtalkDictDir(root: string): string {
  return join(root, 'runtime', 'python', 'Lib', 'site-packages', 'pyopenjtalk', JTALK_DICT_NAME);
}

/**
 * 把插件自带的日语词典解压进 gsv.cpp 的 pyopenjtalk。
 * 已经有就跳过；目录结构不认识或词典缺失时返回 false，让上游自己联网下载（会很慢）。
 */
export async function ensureJtalkDict(root: string): Promise<boolean> {
  if (isDir(jtalkDictDir(root))) return true;
  const pyopenjtalk = join(root, 'runtime', 'python', 'Lib', 'site-packages', 'pyopenjtalk');
  if (!isDir(pyopenjtalk)) return false;
  const tar = fileURLToPath(new URL('../vendor/open_jtalk/open_jtalk_dic_utf_8-1.11.tar.gz', import.meta.url));
  if (!isFile(tar)) return false;
  await extract(tar, pyopenjtalk);
  return isDir(jtalkDictDir(root));
}

/** 常见启动错误翻成人话；面板拿去做 detail 的补充。 */
export function gsvFailureHint(text: string): string | null {
  // 模型缺失必须排在 Vulkan 前面：启动日志通常会先打「ggml_vulkan: found 1 Vulkan devices」，
  // 再报 failed to open GGUF；原来先匹配裸 Vulkan，会把真正的缺模型误报成没有 Vulkan 设备。
  if (/failed to open .*gguf|failed to load model|model.*not found|no such file.*(?:model|\.gguf)|\.gguf.*no such file/i.test(text)) {
    return '模型文件缺失或损坏：请补齐 gsv.cpp 目录里的 models（*.gguf）';
  }
  if (/vkCreateInstance|vkEnumeratePhysicalDevices|VK_ERROR|no suitable (?:vulkan )?device|no vulkan device|vulkan.*(?:fail|error)/i.test(text)) {
    return '没有可用的 Vulkan 设备：请更新显卡驱动，或把设备改成 CPU（很慢）';
  }
  if (/sidecar|text frontend|9882|ECONNREFUSED/i.test(text)) {
    return '文本前端没起来：请确认 gsv.cpp 目录带 Python 与 tools/text_sidecar.py，或先手动启动它';
  }
  if (/EADDRINUSE|address already in use|bind.*fail/i.test(text)) {
    return '端口被占用：请关闭其他 gsv_server 进程，或改用已有服务地址';
  }
  return null;
}

export interface GsvStartSpec {
  /** 一键包目录；externalUrl 非空时可留空。 */
  dir: string;
  /** vulkan（自动）/ vulkan:N（指定 GPU 索引）/ cpu。 */
  device: string;
  dataDir: string;
  /** 参考音频所在目录（会作为 `--allow-path` 传给 gsv_server）。 */
  allowPaths: readonly string[];
  /** 已在运行的服务地址；填了就不起进程。 */
  externalUrl?: string;
}

const READY_TIMEOUT_MS = 90_000;
const POLL_MS = 500;
const TAIL_LINES = 40;

/** 文本前端需要的资源目录；找到哪个就传给 sidecar，找不到就不设这个变量。 */
function sidecarEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  const first = (paths: string[]): string | null => paths.find(isDir) ?? null;
  // 一键包把 g2pw / bert_tokenizer / nltk_data / fast_langdetect 放在 models/frontend 下。
  const frontend = first([
    join(root, 'runtime', 'models', 'frontend'),
    join(root, 'models', 'frontend'),
    join(root, 'runtime', 'frontend'),
    join(root, 'frontend'),
  ]);
  if (frontend) {
    for (const [key, sub] of [
      ['GSV_G2PW_MODEL', 'g2pw'],
      ['GSV_BERT_DIR', 'bert_tokenizer'],
      ['NLTK_DATA', 'nltk_data'],
      ['GSV_FAST_LANGDETECT', 'fast_langdetect'],
    ] as const) {
      const path = join(frontend, sub);
      if (isDir(path)) env[key] = path;
    }
    return env;
  }
  const g2pw = first([
    join(root, 'G2PWModel'),
    join(root, 'runtime', 'models', 'G2PWModel'),
    join(root, 'frontend', 'g2pw'),
    join(root, 'runtime', 'frontend', 'g2pw'),
  ]);
  const bert = first([
    join(root, 'chinese-roberta-wwm-ext-large'),
    join(root, 'runtime', 'models', 'chinese-roberta-wwm-ext-large'),
    join(root, 'runtime', 'frontend', 'bert_tokenizer'),
    join(root, 'frontend', 'bert_tokenizer'),
  ]);
  const nltk = first([join(root, '.nltk_data'), join(root, 'nltk_data'), join(root, 'runtime', '.nltk_data')]);
  if (g2pw) env.GSV_G2PW_MODEL = g2pw;
  if (bert) env.GSV_BERT_DIR = bert;
  if (nltk) env.NLTK_DATA = nltk;
  return env;
}

async function answers(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const body = await res.json().catch(() => null) as { ok?: boolean; engine?: string } | null;
      return !!body && (body.ok === true || body.engine === 'ready');
    }
    if (res.status !== 404) return false;
  } catch { /* 还没起来，试 /docs */ }
  try {
    const res = await fetch(`${url}/docs`, { signal: AbortSignal.timeout(2000) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

const wait = (ms: number) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

export class GsvCppServer {
  private engine: ChildProcess | null = null;
  private sidecar: ChildProcess | null = null;
  private st: GsvServerState = { phase: 'stopped', url: null, pid: null, detail: null, startMs: null, external: false };
  private tail: string[] = [];
  private starting: Promise<void> | null = null;
  /** 每次 stop/新启动递增；旧 launch 在异步等待后发现自己过期就静默退出，不覆盖新状态。 */
  private generation = 0;

  constructor(private readonly log: Logger, private readonly onExit: (detail: string) => void = () => {}) {}

  state(): GsvServerState {
    return { ...this.st };
  }

  output(): string[] {
    return [...this.tail];
  }

  start(spec: GsvStartSpec): Promise<void> {
    if (this.starting) return this.starting;
    if (this.engine) return Promise.resolve();
    const gen = this.generation;
    const run = this.launch(spec, gen)
      .catch(async (err) => {
        if (gen !== this.generation) return;
        const message = err instanceof Error ? err.message : String(err);
        const hint = gsvFailureHint(`${message}\n${this.tail.join('\n')}`);
        await this.stopProcesses();
        this.st = {
          phase: 'error',
          url: null,
          pid: null,
          detail: `${message}${hint ? `（${hint}）` : ''}`,
          startMs: null,
          external: false,
        };
        this.log.warn('gsv.cpp 启动失败', { err: message, tail: this.tail.slice(-5) });
        this.onExit(this.st.detail ?? '');
      })
      .finally(() => { if (this.starting === run) this.starting = null; });
    this.starting = run;
    return run;
  }

  private async stopProcesses(): Promise<void> {
    const procs = [this.engine, this.sidecar].filter((child): child is ChildProcess => !!child);
    this.engine = null;
    this.sidecar = null;
    this.st = { phase: 'stopped', url: null, pid: null, detail: null, startMs: null, external: false };
    await Promise.all(procs.map((child) => this.kill(child)));
  }

  async stop(): Promise<void> {
    this.generation += 1;
    this.starting = null;
    await this.stopProcesses();
  }

  private kill(child: ChildProcess): Promise<void> {
    const pid = child.pid;
    if (!pid || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => resolve();
      child.once('exit', done);
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else {
        try { process.kill(-pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
        setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* 已退出 */ } }, 4000).unref();
      }
      setTimeout(done, 5000).unref();
    });
  }

  private line(chunk: Buffer, prefix = ''): void {
    for (const raw of chunk.toString('utf8').split(/\r?\n/)) {
      const text = raw.trim();
      if (!text) continue;
      this.tail.push(prefix ? `${prefix}${text}` : text);
      if (this.tail.length > TAIL_LINES) this.tail.shift();
      if (this.st.phase === 'starting') this.st.detail = text.slice(0, 200);
    }
  }

  private async launch(spec: GsvStartSpec, gen = this.generation): Promise<void> {
    const stale = (): boolean => gen !== this.generation;
    const started = Date.now();
    this.tail = [];
    const external = (spec.externalUrl ?? '').trim().replace(/\/+$/, '');
    if (external) {
      this.st = { phase: 'starting', url: external, pid: null, detail: '正在连接已有的 gsv.cpp 服务…', startMs: null, external: true };
      for (let i = 0; i < 60; i++) {
        if (stale()) return;
        if (await answers(external)) {
          if (stale()) return;
          this.st = { phase: 'ready', url: external, pid: null, detail: null, startMs: Date.now() - started, external: true };
          return;
        }
        await wait(POLL_MS);
      }
      if (stale()) return;
      this.st = { phase: 'error', url: null, pid: null, detail: `连不上已有的 gsv.cpp 服务：${external}`, startMs: null, external: true };
      this.onExit(this.st.detail ?? '');
      return;
    }

    const report = inspectGsvDir(spec.dir);
    if (!report.ok || !report.exe || !report.models || !report.python || !report.sidecar) {
      throw new Error(report.problem ?? 'gsv.cpp 目录还不完整');
    }
    const root = report.root;
    // 日语词典：一键包没带，插件自带一份，首次启动时补进去（22.6 MB，解压约 1 秒）。
    try {
      if (!(await ensureJtalkDict(root))) {
        this.log.warn('日语词典还没准备好；首次日语合成会由 pyopenjtalk 联网下载（较慢）', { root });
      }
    } catch (err) {
      this.log.warn('解压日语词典失败；首次日语合成会联网下载', { err: String(err) });
    }
    if (stale()) return;
    const help = await probeGsvHelp(report.exe);
    if (stale()) return;
    const allowFlag = help && !help.includes('--allow-path') ? null : '--allow-path';
    const modelsFlag = pickFlag(help, ['--models', '--model-dir'], '--models');

    // 文本前端：优先用独立的空闲端口，并通过 --sidecar 告诉引擎；老构建没有这个参数就退回 9882。
    const sidecarFlag = !help || help.includes('--sidecar') ? '--sidecar' : null;
    const sidecarPort = sidecarFlag ? await freePort() : GSV_SIDECAR_PORT;
    if (stale()) return;
    if (!sidecarFlag && await portOpen(GSV_SIDECAR_PORT)) {
      this.log.warn('gsv.cpp 文本前端端口 9882 已被占用；按已有 sidecar 处理', { root });
    } else {
      const sidecar = spawn(report.python, [report.sidecar, '--host', '127.0.0.1', '--port', String(sidecarPort)], {
        cwd: root,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...sidecarEnv(root) },
      });
      this.sidecar = sidecar;
      let sidecarFailed = false;
      sidecar.stdout!.on('data', (chunk: Buffer) => this.line(chunk, '[text] '));
      sidecar.stderr!.on('data', (chunk: Buffer) => this.line(chunk, '[text] '));
      sidecar.on('error', (err) => { sidecarFailed = true; this.line(Buffer.from(err.message), '[text] '); });
      let up = false;
      for (let i = 0; i < 60; i++) {
        if (stale()) return;
        if (await portOpen(sidecarPort)) { up = true; break; }
        if (sidecarFailed || sidecar.exitCode !== null) break;
        await wait(POLL_MS);
      }
      if (stale()) return;
      if (!up) {
        throw new Error(`文本前端没能在 ${sidecarPort} 起来${this.tail.length ? `：${this.tail.slice(-2).join(' | ')}` : ''}`);
      }
    }

    const port = await freePort();
    if (stale()) return;
    const url = `http://127.0.0.1:${port}`;
    const allow = allowFlag
      ? [...new Set([spec.dataDir, ...spec.allowPaths].filter(Boolean))].flatMap((path) => [allowFlag, path])
      : [];
    const args = [
      '--host', '127.0.0.1',
      '--port', String(port),
      modelsFlag, report.models,
      '--device', spec.device,
      ...(sidecarFlag ? [sidecarFlag, `127.0.0.1:${sidecarPort}`] : []),
      ...allow,
    ];
    const engine = spawn(report.exe, args, {
      cwd: root,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.engine = engine;
    this.st = { phase: 'starting', url, pid: engine.pid ?? null, detail: null, startMs: null, external: false, device: spec.device };
    engine.stdout!.on('data', (chunk: Buffer) => this.line(chunk));
    engine.stderr!.on('data', (chunk: Buffer) => this.line(chunk));
    engine.on('exit', (code) => {
      if (this.engine !== engine) return;
      this.engine = null;
      const last = this.tail.slice(-3).join(' | ');
      const hint = gsvFailureHint(this.tail.join('\n'));
      this.st = {
        phase: 'error',
        url: null,
        pid: null,
        detail: `gsv.cpp 服务退出(${code})：${last}${hint ? `（${hint}）` : ''}`,
        startMs: null,
        external: false,
      };
      this.log.warn('gsv.cpp 服务退出', { code, tail: this.tail.slice(-10) });
      this.onExit(this.st.detail ?? '');
    });
    engine.on('error', (err) => {
      if (this.engine !== engine) return;
      this.engine = null;
      this.st = { phase: 'error', url: null, pid: null, detail: err.message, startMs: null, external: false };
      this.onExit(err.message);
    });

    while (this.engine === engine && !stale() && Date.now() - started < READY_TIMEOUT_MS) {
      if (await answers(url)) {
        if (stale()) return;
        this.st = { phase: 'ready', url, pid: engine.pid ?? null, detail: null, startMs: Date.now() - started, external: false, device: spec.device };
        this.log.info('gsv.cpp 服务就绪', { url, device: spec.device, ms: this.st.startMs });
        return;
      }
      await wait(POLL_MS);
    }
    if (stale()) return;
    if (this.engine === engine) {
      await this.stop();
      const hint = gsvFailureHint(this.tail.join('\n'));
      this.st = {
        phase: 'error',
        url: null,
        pid: null,
        detail: `gsv.cpp 服务 ${READY_TIMEOUT_MS / 1000} 秒内没有就绪${hint ? `（${hint}）` : ''}`,
        startMs: null,
        external: false,
      };
    }
  }
}

export interface GsvSynthOptions {
  /** v5turbo 默认 4 步；v5dev 是 32 步。 */
  sampleSteps: number;
  cfgRate: number;
}

/**
 * `/tts` 请求体：只发 gsv.cpp 认的字段。
 * 不发 `streaming_mode` / `text_split_method` / `batch_size` / `parallel_infer`——这些是 api_v2 专有或语义不同。
 */
export function gsvTtsBody(req: SynthRequest, opts: GsvSynthOptions): Record<string, unknown> {
  return {
    text: req.text,
    text_lang: req.textLang ?? 'auto',
    ref_audio_path: req.refAudio,
    prompt_text: req.refText,
    prompt_lang: req.promptLang ?? 'auto',
    stream: true,
    media_type: 'wav',
    speed_factor: req.speed,
    // 与 PyTorch 链路保持一致：默认 0.3 s 的句间停顿太长，0.1 s 够分句读。
    fragment_interval: 0.1,
    sample_steps: opts.sampleSteps,
    cfg_rate: opts.cfgRate,
    ...(typeof req.seed === 'number' && req.seed >= 0 ? { seed: req.seed } : {}),
  };
}

export async function* gsvSynthesize(
  baseUrl: string,
  req: SynthRequest,
  opts: GsvSynthOptions,
  signal?: AbortSignal,
): AsyncGenerator<PcmChunk> {
  const res = await fetch(new URL('/tts', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal,
    body: JSON.stringify(gsvTtsBody(req, opts)),
  });
  if (!res.ok || !res.body) {
    let message = `HTTP ${res.status}`;
    try {
      const body = await res.json() as { message?: string; code?: string };
      message = [body.code, body.message].filter(Boolean).join(': ') || message;
    } catch { /* 不是 JSON 就带状态码 */ }
    throw new Error(message);
  }
  yield* pcmChunks(res.body as unknown as AsyncIterable<Uint8Array>);
}
