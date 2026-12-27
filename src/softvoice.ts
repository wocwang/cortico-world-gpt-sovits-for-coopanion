/**
 * SoftVoice（轻核语音）第四种本地引擎的插件侧适配层。
 *
 * - `inspectSoftvoiceRuntime` 只读检查完整运行时目录（不启动进程、不下载、不写目录）；
 * - 音色包按上游 `voice_pack.py` 的格式校验、存储、导入与创建；
 * - `SoftvoiceServer` 管理独立 Python worker 的生命周期、健康检查、裸 PCM HTTP 流、
 *   单并发队列与 429 重试，并负责按语言分句（中文/日文 32/24 字符，空格语言 60/40 词边界）。
 *
 * 这里不依赖 `world.ts`，方便单测；不接触 GPT-SoVITS 链路。
 */
import { execFile, execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import type { Logger } from 'cortico/core/types.ts';
import { freePort } from './server.ts';
import type { PcmChunk, SpeechLang } from './synth.ts';

const isFile = (path: string): boolean => {
  try { return statSync(path).isFile(); } catch { return false; }
};

const isDir = (path: string): boolean => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

/** 完整运行时检查结果；面板与 worker 启动共用。 */
export interface SoftvoiceRuntimeReport {
  root: string;
  ok: boolean;
  problem: string | null;
  version: string | null;
  /** 是否完整运行时（无 `speechOnly` 锁）。 */
  full: boolean;
  python: string | null;
  /** 模型所在目录；找不到时为 null。 */
  models: string | null;
  config: string | null;
  model: string | null;
  codec: string | null;
  dll: string | null;
  speechOnly: boolean;
}

/** 音色包参考音频/台本支持的语言（上游 voice.json 的 language 字段）；目标合成语言另见 `SoftvoiceLang`。 */
export const SOFTVOICE_REF_LANGS = ['Chinese', 'English', 'Japanese'] as const;
export type SoftvoiceRefLang = (typeof SOFTVOICE_REF_LANGS)[number];

/** 把 `Chinese` / `zh` / `en` 等写法归一为音色包 language；不认识返回 null。 */
export function normalizeSoftvoiceRefLang(value: unknown): SoftvoiceRefLang | null {
  if (typeof value !== 'string') return null;
  switch (value.trim().toLowerCase()) {
    case 'chinese': case 'zh': case '中文': return 'Chinese';
    case 'english': case 'en': case '英语': case '英文': return 'English';
    case 'japanese': case 'ja': case '日语': case '日文': return 'Japanese';
    default: return null;
  }
}

/** 一个已存音色包的元数据。 `valid=false` 时 `problem` 给原因，面板可标红。 */
export interface SoftvoicePackMeta {
  key: string;
  id: string;
  name: string;
  referenceText: string;
  language: SoftvoiceRefLang;
  sha256: string;
  duration: number;
  dir: string;
  referencePath: string;
  voiceJsonPath: string;
  hasFeatures: boolean;
  frames: number | null;
  valid: boolean;
  problem: string | null;
}

export interface SoftvoicePackManifest {
  format: 'local-voice-pack';
  version: 1;
  id: string;
  name: string;
  referenceText: string;
  language: SoftvoiceRefLang;
  sha256: string;
  duration: number;
}

/** SoftVoice 目标语音语言（与上游 0.5.9 的 10 种原生语言名一一对应）。 */
export const SOFTVOICE_LANGS = ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'it', 'ru', 'pt'] as const;
export type SoftvoiceLang = (typeof SOFTVOICE_LANGS)[number];

/** 仅 SoftVoice 支持、PyTorch / gsv.cpp 尚不支持的显式目标语言。 */
export const SOFTVOICE_ONLY_LANGS: readonly SpeechLang[] = ['de', 'fr', 'es', 'it', 'ru', 'pt'];

/** 语言代码的中文/英文名，用于提示与警告。 */
export const SPEECH_LANG_LABELS: Record<string, string> = {
  auto: '自动 / auto', zh: '中文 / zh', yue: '粤语 / yue', en: '英语 / en', ja: '日语 / ja', ko: '韩语 / ko',
  de: '德语 / de', fr: '法语 / fr', es: '西班牙语 / es', it: '意大利语 / it', ru: '俄语 / ru', pt: '葡萄牙语 / pt',
};

/** SoftVoice 不支持的显式语言（粤语等）；抛出带用户可读原因的错误。 */
export class SoftvoiceUnsupportedLanguage extends Error {
  constructor(setting: string) {
    const label = setting === 'yue' ? '粤语（yue）'
      : softvoiceName(setting) ?? setting;
    super(`SoftVoice 当前支持中文、英语、日语、韩语、德语、法语、西班牙语、意大利语、俄语、葡萄牙语（zh/en/ja/ko/de/fr/es/it/ru/pt）；不支持 ${label}。请把本句语言改为支持的语言，或切回 PyTorch / 云端。`);
    this.name = 'SoftvoiceUnsupportedLanguage';
  }
}

/** 把语言代码或原生名映射成 worker 用的代码；不认识返回 null。 */
export function normalizeSoftvoiceLang(value: unknown): SoftvoiceLang | null {
  if (typeof value !== 'string') return null;
  const lowered = value.trim().toLowerCase();
  for (const code of SOFTVOICE_LANGS) {
    if (lowered === code || lowered === SOFTVOICE_NATIVE_NAMES[code].toLowerCase()) return code;
  }
  return null;
}

const softvoiceName = (setting: string): string | null => normalizeSoftvoiceLang(setting);

/** 10 种目标语言与上游 worker / 原生库语言名的对应关系。 */
export const SOFTVOICE_NATIVE_NAMES: Record<SoftvoiceLang, string> = {
  zh: 'Chinese', en: 'English', ja: 'Japanese', ko: 'Korean', de: 'German',
  fr: 'French', es: 'Spanish', it: 'Italian', ru: 'Russian', pt: 'Portuguese',
};

const SF_KANA = /[\u3041-\u3096\u3099\u309a\u30a1-\u30fa\u30fc]/;
const SF_HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;
const SF_HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/**
 * 从参考台本自动判断音色包的 language 元数据（只写进 voice.json，不决定合成目标语言）。
 * 假名→日语；汉字→中文；拉丁字母→英语；判断不出默认中文。不需要用户在表单里手选。
 */
export function detectSoftvoiceRefLang(text: string): SoftvoiceRefLang {
  const value = String(text ?? '');
  if (SF_KANA.test(value)) return 'Japanese';
  if (SF_HAN.test(value)) return 'Chinese';
  if (/[a-z]/i.test(value)) return 'English';
  return 'Chinese';
}

/**
 * 把一片片段与设置压平成 worker 能接受的语言代码（10 种）：
 * - 显式 zh/en/ja/ko/de/fr/es/it/ru/pt 原样透传（尊重显式覆盖，即使混排）；
 * - `auto`：假名→ja；否则韩文→ko；否则汉字→zh；否则拉丁→en；否则 zh；
 * - `yue` 等不支持的显式覆盖：明确拒绝，不静默用中文冒充。
 */
export function softvoiceLangFor(piece: string, setting: SpeechLang | string): SoftvoiceLang {
  const explicit = normalizeSoftvoiceLang(setting);
  if (explicit) return explicit;
  if (setting === 'auto') {
    if (SF_KANA.test(piece)) return 'ja';
    if (SF_HANGUL.test(piece)) return 'ko';
    if (SF_HAN.test(piece)) return 'zh';
    if (/[a-z]/i.test(piece)) return 'en';
    return 'zh';
  }
  throw new SoftvoiceUnsupportedLanguage(String(setting || 'unknown'));
}

const PYTHON_CANDIDATES = (root: string, platform: NodeJS.Platform = process.platform): string[] => (
  platform === 'darwin'
    ? [
      join(root, '.runtime-native', 'venv', 'bin', 'python3'),
      join(root, 'runtime', 'bin', 'python3'),
      join(root, 'python', 'bin', 'python3'),
      join(root, 'venv', 'bin', 'python3'),
      join(root, '.venv', 'bin', 'python3'),
      join(root, 'runtime', 'venv', 'bin', 'python3'),
    ]
    : [
      join(root, '.runtime-native', 'venv', 'Scripts', 'python.exe'),
      join(root, 'runtime', 'python', 'python.exe'),
      join(root, 'python', 'python.exe'),
      join(root, 'runtime', 'python.exe'),
      join(root, 'venv', 'Scripts', 'python.exe'),
      join(root, '.venv', 'Scripts', 'python.exe'),
      join(root, 'runtime', 'venv', 'Scripts', 'python.exe'),
    ]
);

function packageVersionFiles(root: string): string[] {
  return [
    join(root, 'src', 'coopanion_soft_voice', '__init__.py'),
    join(root, 'python', 'Lib', 'site-packages', 'coopanion_soft_voice', '__init__.py'),
    join(root, 'runtime', 'Lib', 'site-packages', 'coopanion_soft_voice', '__init__.py'),
    join(root, '.runtime-native', 'venv', 'Lib', 'site-packages', 'coopanion_soft_voice', '__init__.py'),
    join(root, 'venv', 'Lib', 'site-packages', 'coopanion_soft_voice', '__init__.py'),
  ];
}

function detectVersion(root: string, portable: unknown): string | null {
  if (portable && typeof portable === 'object' && typeof (portable as { version?: unknown }).version === 'string') {
    return (portable as { version: string }).version;
  }
  for (const file of packageVersionFiles(root)) {
    if (!isFile(file)) continue;
    try {
      const m = /__version__\s*=\s*['"]([^'"]+)['"]/.exec(readFileSync(file, 'utf8'));
      if (m?.[1]) return m[1];
    } catch { /* 读不到就继续找 */ }
  }
  return null;
}

/** SoftVoice 支持的平台：Windows x64（Vulkan）与 macOS Apple Silicon（Metal）。 */
export function softvoicePlatformSupported(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return platform === 'win32' || (platform === 'darwin' && arch === 'arm64');
}

/** 平台不支持时的用户可读原因；支持时返回 null。 */
export function softvoicePlatformProblem(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === 'win32') return null;
  if (platform === 'darwin') {
    return arch === 'arm64' ? null : 'SoftVoice 的 macOS 版仅支持 Apple Silicon（M1 及以上）；Intel Mac 不可用';
  }
  return 'SoftVoice 仅支持 Windows（Vulkan）与 macOS Apple Silicon（Metal）；当前平台不可用';
}

/**
 * 原生文件接口要求英文路径；含中文/非 ASCII 时给出明确提示，
 * 让用户把完整运行时移到纯英文路径后再用。
 */
export function softvoicePathProblem(input: string): string | null {
  const root = input.trim();
  if (root && /[^\x00-\x7F]/.test(root)) {
    return 'SoftVoice 完整运行时路径包含中文或非 ASCII 字符；请将运行时移到纯英文路径（例如 D:\\CoopanionVoice\\runtime 或 /Users/Shared/CoopanionVoice/runtime）后重试';
  }
  return null;
}

/**
 * 只读检查 SoftVoice 运行时目录：Windows 走完整运行时（含音色编码器）或托管安装的便携运行时
 * （`speechOnly`，仅内置音色）；macOS Apple Silicon 只支持自备完整运行时（`libqwen.dylib` +
 * Metal，`bin/python3`）。上游原始便携包没有 native-runtime.json，不会被当作可用目录。
 */
export function inspectSoftvoiceRuntime(
  input: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SoftvoiceRuntimeReport {
  const root = input.trim();
  const empty: SoftvoiceRuntimeReport = {
    root, ok: false, problem: null, version: null, full: false, python: null, models: null,
    config: null, model: null, codec: null, dll: null, speechOnly: false,
  };
  if (!root) return { ...empty, problem: '还没选择 SoftVoice 完整运行时目录' };
  if (!isDir(root)) return { ...empty, problem: `目录不存在：${root}` };
  const platformProblem = softvoicePlatformProblem(platform, arch);
  if (platformProblem) return { ...empty, problem: platformProblem };
  // 纯英文/ASCII 路径限制来自 Windows 原生文件接口；macOS 的 dylib/Python 能处理 Unicode 路径。
  if (platform === 'win32') {
    const pathProblem = softvoicePathProblem(root);
    if (pathProblem) return { ...empty, problem: pathProblem };
  }

  const macOS = platform === 'darwin';
  let portable: unknown = null;
  const portablePath = join(root, 'portable-manifest.json');
  if (isFile(portablePath)) {
    try { portable = readJson(portablePath); } catch { /* 便携清单坏了不当作可用 */ }
  }

  const nativePath = join(root, 'native-runtime.json');
  let configPath: string | null = null;
  let cfg: Record<string, unknown> | null = null;
  let configProblem: string | null = null;
  if (isFile(nativePath)) {
    configPath = nativePath;
    try {
      const parsed = readJson(nativePath);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cfg = parsed as Record<string, unknown>;
      else configProblem = 'native-runtime.json 不是有效的 JSON 对象';
    } catch {
      configProblem = 'native-runtime.json 读取失败或不是有效 JSON';
    }
  } else if (!macOS && portable && typeof portable === 'object') {
    const runtime = (portable as { runtime?: unknown }).runtime;
    if (runtime && typeof runtime === 'object' && !Array.isArray(runtime)) {
      configPath = portablePath;
      cfg = runtime as Record<string, unknown>;
    }
  }

  const version = detectVersion(root, portable);
  const python = PYTHON_CANDIDATES(root, platform).find(isFile) ?? null;
  if (!cfg) {
    return { ...empty, version, python, problem: configProblem ?? '缺少 native-runtime.json（这不是 SoftVoice 完整运行时目录）' };
  }

  const speechOnly = !!cfg.speechOnly;
  const resolvePath = (value: unknown): string | null => {
    if (typeof value !== 'string' || !value.trim()) return null;
    return isAbsolute(value) ? value : resolve(root, value);
  };
  // macOS 配置用 dylib 字段；同时兼容沿用 dll 字段的配置。
  const dll = resolvePath(macOS ? (cfg.dylib ?? cfg.dll) : cfg.dll);
  const model = resolvePath(cfg.model);
  const codec = resolvePath(cfg.codec);
  const models = model ? dirname(model) : null;

  if (speechOnly && !isFile(nativePath)) {
    return {
      root, ok: false, problem: '检测到上游精简便携包，但缺少 native-runtime.json；请用面板「下载便携版」由插件生成配置，或改用完整运行时',
      version, full: false, python, models, config: configPath, model, codec, dll, speechOnly: true,
    };
  }

  const missing: string[] = [];
  if (!dll || !isFile(dll)) missing.push(macOS ? '推理引擎动态库（libqwen.dylib）' : '推理引擎 DLL');
  if (!model || !isFile(model)) missing.push('Talker 模型');
  if (!codec || !isFile(codec)) missing.push('Tokenizer/Codec 模型');
  if (!python) {
    missing.push(macOS
      ? 'Python（.runtime-native/venv/bin/python3 或 runtime/bin/python3）'
      : 'Python（.runtime-native/venv/Scripts/python.exe 或 runtime/python/python.exe）');
  }
  const problem = missing.length ? `运行时缺文件：${missing.join('、')}` : null;

  if (speechOnly) {
    return {
      root, ok: problem === null, problem, version, full: false, python, models,
      config: configPath, model, codec, dll, speechOnly: true,
    };
  }

  return {
    root, ok: problem === null, problem, version, full: true, python, models,
    config: configPath, model, codec, dll, speechOnly: false,
  };
}

// ---------------------------------------------------------------- 音色包校验与存储

const MAX_PACK_ZIP = 2 * 1024 * 1024;
const MAX_PACK_AUDIO = 800_000;
const MAX_VOICE_JSON = 16_000;
const PACK_ID = /^[a-z][a-z0-9-]{2,47}$/;
const PACK_KEY = /^[a-z][a-z0-9-]{2,47}-[a-f0-9]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const codepoints = (value: string): number => [...value].length;

/** 与上游 `voice_pack.validate()` 对齐：只保留批准的标量字段与 duration。 */
function validatePackManifest(raw: unknown, audio: Buffer): SoftvoicePackManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('voice.json 必须是 JSON 对象');
  const m = raw as Record<string, unknown>;
  if (m.format !== undefined && m.format !== 'local-voice-pack') throw new Error('音色包格式须为 local-voice-pack');
  if (m.version !== undefined && m.version !== 1) throw new Error('音色包 version 必须为 1');
  const id = typeof m.id === 'string' ? m.id.trim() : '';
  if (!PACK_ID.test(id) || id.endsWith('-')) throw new Error('音色 ID 须为 3–48 位小写字母、数字或连字符，且以字母开头、不以连字符结尾');
  const name = typeof m.name === 'string' ? m.name.trim() : '';
  if (!name || codepoints(name) > 60) throw new Error('音色名称不能为空且不得超过 60 个字符');
  const referenceText = typeof m.referenceText === 'string' ? m.referenceText.trim() : '';
  if (!referenceText || codepoints(referenceText) > 300) throw new Error('参考文本不能为空且不得超过 300 个字符（需与参考音频内容一致）');
  const language = normalizeSoftvoiceRefLang(m.language);
  if (!language) throw new Error('参考音频语言仅支持中文（Chinese）、英语（English）或日语（Japanese）');
  if (typeof m.sha256 !== 'string' || !SHA256_HEX.test(m.sha256)) throw new Error('voice.json 缺少有效的 sha256');
  if (audio.length > MAX_PACK_AUDIO) throw new Error('参考音频不得超过 800,000 字节（约 16.6 秒）');
  if (audio.length === 0) throw new Error('参考音频为空');
  if (sha256(audio) !== m.sha256) throw new Error('参考音频 SHA256 与 voice.json 不一致');
  const wav = validatePackWav(audio);
  return {
    format: 'local-voice-pack',
    version: 1,
    id,
    name,
    referenceText,
    language,
    sha256: m.sha256,
    duration: wav.duration,
  };
}

function validatePackWav(buf: Buffer): { duration: number; peak: number } {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('参考音频必须是 RIFF/WAVE 文件');
  }
  let at = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number; align: number; byteRate: number } | null = null;
  let data: Buffer | null = null;
  while (at + 8 <= buf.length) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = at + 8;
    if (body + size > buf.length) throw new Error('WAV 文件被截断');
    if (id === 'fmt ') {
      if (size < 16) throw new Error('WAV fmt 块不完整');
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        byteRate: buf.readUInt32LE(body + 8),
        align: buf.readUInt16LE(body + 12),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(body, body + size);
    }
    at = body + size + (size & 1);
  }
  if (!fmt) throw new Error('WAV 缺少 fmt 块');
  if (fmt.format !== 1) throw new Error('参考音频必须为 PCM（format=1）WAV');
  if (fmt.channels !== 1) throw new Error('参考音频必须为单声道');
  if (fmt.rate !== 24_000) throw new Error('参考音频必须为 24 kHz 采样率');
  if (fmt.bits !== 16) throw new Error('参考音频必须为 16-bit PCM');
  if (fmt.align !== 2 || fmt.byteRate !== 48_000) throw new Error('参考音频的 WAV 块参数不正确（应为 16-bit 单声道 24 kHz）');
  if (!data) throw new Error('WAV 缺少 data 块');
  if (data.length % 2 !== 0) throw new Error('参考音频 data 长度不是 16-bit 样本的整数倍');
  const frames = data.length / 2;
  const duration = frames / 24_000;
  if (duration < 3 || duration > 15) throw new Error(`参考音频应为 3–15 秒（当前 ${duration.toFixed(2)} 秒）`);
  let peak = 0;
  for (let i = 0; i < data.length; i += 2) {
    const sample = data.readInt16LE(i);
    const abs = sample < 0 ? -sample : sample;
    if (abs > peak) peak = abs;
  }
  if (peak < 100) throw new Error('参考音频几乎无声（峰值过低）');
  return { duration, peak };
}

/** 校验 SoftVoice 参考/情绪 WAV（24 kHz 单声道 PCM16、3–15 秒、非静音）。 */
export function validateSoftvoiceWav(bytes: Uint8Array): { duration: number; peak: number } {
  return validatePackWav(Buffer.from(bytes));
}

const TARGET_WAV_RATE = 24_000;
const MAX_SOURCE_WAV = 32 * 1024 * 1024;

interface SourceWavFormat {
  /** 1 = PCM，3 = IEEE float。 */
  format: number;
  channels: number;
  rate: number;
  bits: number;
  align: number;
}

function parseSourceWav(buf: Buffer): { fmt: SourceWavFormat; data: Buffer } {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('参考音频必须是 RIFF/WAVE 文件');
  }
  if (buf.length > MAX_SOURCE_WAV) throw new Error('参考音频过大（上限 32 MB）');
  let at = 12;
  let fmt: SourceWavFormat | null = null;
  let data: Buffer | null = null;
  while (at + 8 <= buf.length) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = at + 8;
    if (body + size > buf.length) throw new Error('WAV 文件被截断');
    if (id === 'fmt ') {
      if (size < 16) throw new Error('WAV fmt 块不完整');
      let format = buf.readUInt16LE(body);
      if (format === 0xfffe) {
        if (size < 40) throw new Error('WAV 扩展 fmt 块不完整');
        format = buf.readUInt16LE(body + 24);
      }
      fmt = {
        format,
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
        align: buf.readUInt16LE(body + 12),
      };
    } else if (id === 'data') {
      data = buf.subarray(body, body + size);
    }
    at = body + size + (size & 1);
  }
  if (!fmt) throw new Error('WAV 缺少 fmt 块');
  if (!data) throw new Error('WAV 缺少 data 块');
  return { fmt, data };
}

function decodeWavMono(data: Buffer, fmt: SourceWavFormat): Float32Array {
  const bytesPer = fmt.bits / 8;
  if (!Number.isInteger(bytesPer)) throw new Error(`不支持的 WAV 位深：${fmt.bits}-bit`);
  if (fmt.format === 1 && ![8, 16, 24, 32].includes(fmt.bits)) throw new Error(`不支持的 PCM WAV 位深：${fmt.bits}-bit`);
  if (fmt.format === 3 && ![32, 64].includes(fmt.bits)) throw new Error(`不支持的浮点 WAV 位深：${fmt.bits}-bit`);
  if (fmt.format !== 1 && fmt.format !== 3) throw new Error('参考音频必须为 PCM 或 IEEE float WAV');
  if (fmt.channels < 1 || fmt.channels > 8) throw new Error(`不支持的声道数：${fmt.channels}`);
  if (fmt.rate < 8000 || fmt.rate > 384_000) throw new Error(`不支持的采样率：${fmt.rate} Hz`);
  const expectedAlign = fmt.channels * bytesPer;
  if (fmt.align !== expectedAlign) throw new Error('WAV 的块对齐参数不正确');
  if (data.length % expectedAlign !== 0) throw new Error('参考音频 data 长度与声道/位深不匹配');
  const frames = data.length / expectedAlign;
  if (frames < 1) throw new Error('参考音频为空');
  const out = new Float32Array(frames);
  let off = 0;
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) {
      let v = 0;
      if (fmt.format === 1) {
        if (fmt.bits === 8) v = (data[off]! - 128) / 128;
        else if (fmt.bits === 16) v = data.readInt16LE(off) / 32768;
        else if (fmt.bits === 24) {
          const raw = data[off]! | (data[off + 1]! << 8) | (data[off + 2]! << 16);
          v = ((raw << 8) >> 8) / 8388608;
        } else v = data.readInt32LE(off) / 2147483648;
      } else if (fmt.bits === 32) v = data.readFloatLE(off);
      else v = data.readDoubleLE(off);
      if (Number.isFinite(v)) sum += v;
      off += bytesPer;
    }
    out[i] = sum / fmt.channels;
  }
  return out;
}

/** 加 Blackman 窗的带限 sinc 重采样；降采样时按目标/源采样率截止，避免混叠。 */
function resampleMono(input: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate) return input;
  const outLen = Math.max(1, Math.round((input.length * dstRate) / srcRate));
  const ratio = srcRate / dstRate;
  const cutoff = Math.min(1, dstRate / srcRate);
  const halfWidth = Math.min(128, Math.max(8, Math.ceil(12 / cutoff)));
  const out = new Float32Array(outLen);
  const len = input.length;
  for (let n = 0; n < outLen; n++) {
    const t = n * ratio;
    const lo = Math.max(0, Math.floor(t - halfWidth));
    const hi = Math.min(len - 1, Math.ceil(t + halfWidth));
    let acc = 0;
    let sum = 0;
    for (let k = lo; k <= hi; k++) {
      const d = t - k;
      if (Math.abs(d) > halfWidth) continue;
      const h = d === 0 ? cutoff : Math.sin(Math.PI * cutoff * d) / (Math.PI * d);
      const win = 0.42 + 0.5 * Math.cos((Math.PI * d) / halfWidth) + 0.08 * Math.cos((2 * Math.PI * d) / halfWidth);
      const weight = h * win;
      acc += input[k]! * weight;
      sum += weight;
    }
    out[n] = sum !== 0 ? acc / sum : input[Math.min(len - 1, Math.max(0, Math.round(t)))]!;
  }
  return out;
}

function encodePcm16Wav(samples: Float32Array, rate = TARGET_WAV_RATE): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(0.999969482421875, samples[i] ?? 0));
    data.writeInt16LE(Math.round(v * 32768), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/**
 * 把用户提供的常见 WAV（44.1/48/96 kHz、立体声、8/16/24/32-bit 或 float）转换为
 * SoftVoice 上游音色包要求的 24 kHz 单声道 PCM16；已经是标准格式则原样返回，保持 SHA256/key 不变。
 */
export function normalizeSoftvoiceRefWav(input: Uint8Array): Buffer {
  const buf = Buffer.from(input);
  const { fmt, data } = parseSourceWav(buf);
  if (fmt.format === 1 && fmt.channels === 1 && fmt.rate === TARGET_WAV_RATE && fmt.bits === 16) {
    return buf;
  }
  const bytesPer = fmt.bits / 8;
  const align = fmt.align || fmt.channels * bytesPer;
  const duration = Math.floor(data.length / Math.max(1, align)) / fmt.rate;
  if (!Number.isFinite(duration) || duration < 3 || duration > 15) {
    throw new Error(`参考音频应为 3–15 秒（当前 ${Number.isFinite(duration) ? duration.toFixed(2) : '?'} 秒）`);
  }
  const mono = decodeWavMono(data, fmt);
  return encodePcm16Wav(resampleMono(mono, fmt.rate, TARGET_WAV_RATE));
}

/** 与 Python `json.dumps(..., sort_keys=True, ensure_ascii=False)` 对齐的序列化，保证包 key 和上游一致。 */
function canonicalPackJson(manifest: SoftvoicePackManifest): string {
  const entries: Array<[string, string]> = [
    ['duration', Number.isInteger(manifest.duration) ? `${manifest.duration}.0` : String(manifest.duration)],
    ['format', JSON.stringify(manifest.format)],
    ['id', JSON.stringify(manifest.id)],
    ['language', JSON.stringify(manifest.language)],
    ['name', JSON.stringify(manifest.name)],
    ['referenceText', JSON.stringify(manifest.referenceText)],
    ['sha256', JSON.stringify(manifest.sha256)],
    ['version', String(manifest.version)],
  ];
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(', ')}}`;
}

export function softvoicePackKey(manifest: SoftvoicePackManifest): string {
  return `${manifest.id}-${createHash('sha256').update(canonicalPackJson(manifest)).digest('hex').slice(0, 12)}`;
}

const packRoot = (dataDir: string): string => join(dataDir, 'softvoice', 'voices');

function featuresFrames(file: string): number | null {
  if (!isFile(file)) return null;
  try {
    const doc = readJson(file) as { payload?: unknown; sha256?: unknown };
    if (typeof doc.payload !== 'string' || typeof doc.sha256 !== 'string') return null;
    if (sha256(Buffer.from(doc.payload, 'utf8')) !== doc.sha256) return null;
    const payload = JSON.parse(doc.payload) as { frames?: unknown };
    return typeof payload.frames === 'number' && Number.isInteger(payload.frames) && payload.frames >= 1 ? payload.frames : null;
  } catch {
    return null;
  }
}

function packMetaFromDir(dir: string, key: string): SoftvoicePackMeta {
  const voiceJsonPath = join(dir, 'voice.json');
  const referencePath = join(dir, 'reference.wav');
  const featuresPath = join(dir, 'features.json');
  const hasFeatures = isFile(featuresPath);
  const base = {
    key, id: '', name: '', referenceText: '', language: 'Chinese' as const, sha256: '', duration: 0,
    dir, referencePath, voiceJsonPath, hasFeatures, frames: null as number | null, valid: false, problem: null as string | null,
  };
  try {
    if (!isFile(voiceJsonPath)) throw new Error('缺少 voice.json');
    if (!isFile(referencePath)) throw new Error('缺少 reference.wav');
    const manifest = validatePackManifest(readJson(voiceJsonPath), readFileSync(referencePath));
    const computed = softvoicePackKey(manifest);
    if (computed !== key) throw new Error(`音色包目录 key（${key}）与内容不符（应为 ${computed}）`);
    return {
      ...base, id: manifest.id, name: manifest.name, referenceText: manifest.referenceText,
      language: manifest.language, sha256: manifest.sha256, duration: manifest.duration,
      frames: featuresFrames(featuresPath), valid: true, problem: null,
    };
  } catch (err) {
    return { ...base, problem: err instanceof Error ? err.message : String(err) };
  }
}

/** 读取一个音色包（校验 manifest、WAV 与目录 key）。目录不存在或无效时抛出。 */
export function readSoftvoicePack(dataDir: string, key: string): SoftvoicePackMeta {
  if (!PACK_KEY.test(key)) throw new Error('音色包 key 格式不正确');
  const root = resolve(packRoot(dataDir));
  const dir = resolve(root, key);
  const inside = dir.startsWith(`${root}${process.platform === 'win32' ? '\\' : '/'}`);
  if (!inside) throw new Error('非法的音色包路径');
  if (!isDir(dir)) throw new Error(`找不到音色包：${key}`);
  const meta = packMetaFromDir(dir, key);
  if (!meta.valid) throw new Error(meta.problem ?? '音色包无效');
  return meta;
}

/** 列出 `<dataDir>/softvoice/voices/` 下的音色包；无效包也返回，方便面板标红。 */
export function listSoftvoicePacks(dataDir: string): SoftvoicePackMeta[] {
  const root = packRoot(dataDir);
  let entries: string[] = [];
  try {
    entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  const keys = entries.filter((name) => !name.startsWith('.') && /^[a-z][a-z0-9-]{2,47}-[a-f0-9]{12}$/.test(name)).sort();
  return keys.map((key) => packMetaFromDir(join(root, key), key));
}

const PRESET_PACK_ROOT = fileURLToPath(new URL('../assets/softvoice-presets', import.meta.url));
const PRESET_ORDER = ['dfy'];
/** 不再随包提供的 SoftVoice 预设（0.16.6 移除 female/male，0.16.13 移除 xll）；旧数据目录副本会被自动清理。 */
export const RETIRED_SOFTVOICE_PRESET_KEYS = ['female-8a3a3d8cf04d', 'male-2a09a33f5afa', 'xll-8b209ac77575'] as const;
const RETIRED_PRESET_SET = new Set<string>(RETIRED_SOFTVOICE_PRESET_KEYS);
export function isRetiredSoftvoicePresetKey(key: string): boolean {
  return RETIRED_PRESET_SET.has(key.trim());
}

/**
 * 随包内置的 SoftVoice 预设音色（复用 GPT-SoVITS 预设的中文参考音频：dfy）。
 * 首次使用时复制到 `<dataDir>/softvoice/voices/<key>/`（只写插件数据目录，不写包目录），
 * 之后由 worker 正常提取并在数据目录缓存 features.json；已有有效目录（含特征缓存）不覆盖。
 */
export function listSoftvoicePresets(dataDir: string, presetRoot = PRESET_PACK_ROOT): SoftvoicePackMeta[] {
  const root = packRoot(dataDir);
  for (const retired of RETIRED_SOFTVOICE_PRESET_KEYS) {
    try { rmSync(join(root, retired), { recursive: true, force: true }); } catch { /* 清理旧预设失败不影响列表 */ }
    try { rmSync(join(dataDir, 'softvoice', 'emotions', retired), { recursive: true, force: true }); } catch { /* 同上 */ }
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(presetRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  const metas: SoftvoicePackMeta[] = [];
  for (const key of entries.filter((name) => PACK_KEY.test(name))) {
    const source = join(presetRoot, key);
    if (!packMetaFromDir(source, key).valid) continue;
    const dest = join(root, key);
    let meta = isDir(dest) ? packMetaFromDir(dest, key) : null;
    if (!meta?.valid) {
      try {
        mkdirSync(root, { recursive: true });
        const temp = join(root, `.preset-${randomBytes(4).toString('hex')}`);
        mkdirSync(temp, { recursive: true });
        copyFileSync(join(source, 'voice.json'), join(temp, 'voice.json'));
        copyFileSync(join(source, 'reference.wav'), join(temp, 'reference.wav'));
        if (isDir(dest)) rmSync(dest, { recursive: true, force: true });
        renameSync(temp, dest);
        meta = packMetaFromDir(dest, key);
      } catch {
        meta = packMetaFromDir(source, key);
      }
    }
    if (meta?.valid) metas.push(meta);
  }
  const rank = (id: string): number => {
    const at = PRESET_ORDER.indexOf(id);
    return at < 0 ? PRESET_ORDER.length : at;
  };
  metas.sort((a, b) => rank(a.id) - rank(b.id) || a.key.localeCompare(b.key));
  return metas;
}

// ---------------------------------------------------------------- ZIP 严格解析

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttr: number;
  localOffset: number;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function parseZip(buf: Buffer): ZipEntry[] {
  if (buf.length < 22 || buf.length > MAX_PACK_ZIP) throw new Error('ZIP 不得超过 2 MiB');
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件');
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const entriesDisk = buf.readUInt16LE(eocd + 8);
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const commentLen = buf.readUInt16LE(eocd + 20);
  if (disk !== 0 || cdDisk !== 0 || entriesDisk !== total) throw new Error('不支持分卷 ZIP');
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('不支持 ZIP64');
  if (eocd + 22 + commentLen > buf.length) throw new Error('ZIP 结尾不完整');
  if (cdOffset + cdSize > eocd) throw new Error('ZIP 中央目录越界');

  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  let at = cdOffset;
  for (let i = 0; i < total; i++) {
    if (at + 46 > cdOffset + cdSize) throw new Error('ZIP 中央目录条目不完整');
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('ZIP 中央目录条目损坏');
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const compressedSize = buf.readUInt32LE(at + 20);
    const uncompressedSize = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentSize = buf.readUInt16LE(at + 32);
    const diskStart = buf.readUInt16LE(at + 34);
    const externalAttr = buf.readUInt32LE(at + 38);
    const localOffset = buf.readUInt32LE(at + 42);
    if (at + 46 + nameLen > cdOffset + cdSize) throw new Error('ZIP 文件名越界');
    const nameBytes = buf.subarray(at + 46, at + 46 + nameLen);
    const name = nameBytes.toString('utf8');
    at += 46 + nameLen + extraLen + commentSize;
    if (!name || name.includes('\\') || name.startsWith('/') || name.split('/').includes('..') || name.includes('\0')) {
      throw new Error('ZIP 含非法路径');
    }
    if (name.endsWith('/') || name.includes('/')) throw new Error('音色包 ZIP 根目录只能包含 voice.json 和 reference.wav');
    if (seen.has(name)) throw new Error('ZIP 含重复文件名');
    seen.add(name);
    if (flags & 1) throw new Error('不支持加密 ZIP');
    if (diskStart !== 0) throw new Error('不支持分卷 ZIP');
    if (((externalAttr >>> 16) & 0o170000) === 0o120000) throw new Error('不支持符号链接');
    if (method !== 0 && method !== 8) throw new Error('ZIP 使用了不支持的压缩方法');
    if (uncompressedSize > (name === 'voice.json' ? MAX_VOICE_JSON : MAX_PACK_AUDIO)) throw new Error('音色包内文件超过大小限制');
    if (compressedSize > MAX_PACK_ZIP) throw new Error('ZIP 条目超过大小限制');
    entries.push({ name, method, flags, crc, compressedSize, uncompressedSize, externalAttr, localOffset });
  }
  if (at !== cdOffset + cdSize) throw new Error('ZIP 中央目录长度不一致');
  return entries;
}

function extractZipEntry(buf: Buffer, entry: ZipEntry): Buffer {
  const at = entry.localOffset;
  if (at + 30 > buf.length) throw new Error('ZIP 本地文件头越界');
  if (buf.readUInt32LE(at) !== 0x04034b50) throw new Error('ZIP 本地文件头损坏');
  const flags = buf.readUInt16LE(at + 6);
  const method = buf.readUInt16LE(at + 8);
  if (flags & 1) throw new Error('不支持加密 ZIP');
  if (method !== entry.method) throw new Error('ZIP 本地文件头压缩方法不一致');
  const nameLen = buf.readUInt16LE(at + 26);
  const extraLen = buf.readUInt16LE(at + 28);
  const start = at + 30 + nameLen + extraLen;
  const end = start + entry.compressedSize;
  if (end > buf.length) throw new Error('ZIP 文件内容越界');
  const compressed = buf.subarray(start, end);
  let out: Buffer;
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) throw new Error('ZIP 存储条目长度不一致');
    out = Buffer.from(compressed);
  } else {
    try {
      out = inflateRawSync(compressed, { maxOutputLength: entry.uncompressedSize || 1 });
    } catch {
      throw new Error('ZIP 解压失败');
    }
  }
  if (out.length !== entry.uncompressedSize) throw new Error('ZIP 解压后长度不一致');
  if (crc32(out) !== entry.crc) throw new Error('ZIP 文件 CRC 校验失败');
  return out;
}

function readPackZip(bytes: Buffer): { manifest: SoftvoicePackManifest; audio: Buffer } {
  if (!bytes.length || bytes.length > MAX_PACK_ZIP) throw new Error('音色包 ZIP 不得超过 2 MiB');
  const entries = parseZip(bytes);
  const names = entries.map((e) => e.name).sort();
  if (names.length !== 2 || names[0] !== 'reference.wav' || names[1] !== 'voice.json') {
    throw new Error('音色包 ZIP 根目录必须且只能包含 voice.json 和 reference.wav');
  }
  const byName = new Map(entries.map((e) => [e.name, e]));
  const voiceBytes = extractZipEntry(bytes, byName.get('voice.json')!);
  const audio = extractZipEntry(bytes, byName.get('reference.wav')!);
  let raw: unknown;
  try {
    raw = JSON.parse(voiceBytes.toString('utf8'));
  } catch {
    throw new Error('voice.json 不是有效的 JSON');
  }
  return { manifest: validatePackManifest(raw, audio), audio };
}

function writePackDir(dataDir: string, manifest: SoftvoicePackManifest, audio: Buffer): SoftvoicePackMeta {
  const root = packRoot(dataDir);
  mkdirSync(root, { recursive: true });
  const key = softvoicePackKey(manifest);
  const dest = join(root, key);
  if (isDir(dest)) {
    const existing = packMetaFromDir(dest, key);
    if (existing.valid) return existing;
    throw new Error(`同内容的音色包目录已存在但已损坏：${existing.problem ?? key}`);
  }
  const temp = join(root, `.import-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(temp, { recursive: true });
    writeFileSync(join(temp, 'reference.wav'), audio);
    writeFileSync(join(temp, 'voice.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    renameSync(temp, dest);
  } finally {
    if (existsSync(temp)) rmSync(temp, { recursive: true, force: true });
  }
  return readSoftvoicePack(dataDir, key);
}

/** 导入上游格式的 ZIP 音色包；同内容幂等，同 id 不同内容生成新 key，不覆盖。 */
export function importSoftvoiceZip(dataDir: string, _name: string, bytes: Uint8Array): SoftvoicePackMeta {
  const { manifest, audio } = readPackZip(Buffer.from(bytes));
  return writePackDir(dataDir, manifest, audio);
}

/** 从一段 WAV + 名称 + 转录创建音色包；不加载模型、不提取特征。language 缺省按转录自动判断。 */
export function createSoftvoicePack(
  dataDir: string,
  wavBytes: Uint8Array,
  meta: { name: string; text: string; id?: string; language?: string },
): SoftvoicePackMeta {
  const audio = normalizeSoftvoiceRefWav(wavBytes);
  const name = String(meta.name ?? '').trim();
  const referenceText = String(meta.text ?? '').trim();
  let id = String(meta.id ?? '').trim().toLowerCase();
  if (!id) id = `voice-${randomBytes(4).toString('hex')}`;
  const rawLang = String(meta.language ?? '').trim();
  const language = rawLang ? normalizeSoftvoiceRefLang(rawLang) : detectSoftvoiceRefLang(referenceText);
  if (!language) throw new Error('参考音频语言仅支持中文（Chinese）、英语（English）或日语（Japanese）');
  const manifest = validatePackManifest({
    format: 'local-voice-pack', version: 1, id, name, referenceText, language, sha256: sha256(audio),
  }, audio);
  return writePackDir(dataDir, manifest, audio);
}

/** 删除非激活音色包；拒绝删除当前激活包（传 activeKey）。 */
export function removeSoftvoicePack(dataDir: string, key: string, activeKey = ''): boolean {
  if (!PACK_KEY.test(key)) throw new Error('音色包 key 格式不正确');
  if (activeKey && key === activeKey) throw new Error('当前正在使用的音色包不能删除，请先切换到其他音色。');
  const root = resolve(packRoot(dataDir));
  const dir = resolve(root, key);
  if (!dir.startsWith(root) || dir === root) throw new Error('非法的音色包路径');
  if (!isDir(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------- 分句与裸 PCM 流

const WORD_SENTENCE = /(?<=[.!?…])\s+|(?<=[.!?…]["'”’»)\]])\s+/g;
const WORD_SPACE = /\s+/g;
const WORD_CLAUSE = /[,;:，；：、—…]+/g;

/**
 * 空格分词语言（英/韩/德/法/西/意/俄/葡）的分段（对齐上游 0.5.9 的 split_words_text）：
 * 按句末标点、逗号、空格切开，单段 ≤60 字符且目标约 40 字符，不切断单词。
 */
export function splitSoftvoiceWords(text: string, maxChars = 60, targetChars = 40): string[] {
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new Error('maxChars must be a positive integer');
  if (!Number.isInteger(targetChars) || targetChars < 1 || targetChars > maxChars) throw new Error('targetChars must be within the piece limit');
  const normalized = String(text ?? '').replace(WORD_SPACE, ' ').trim();
  if (!normalized) return [];
  const pieces: string[] = [];
  let current = '';
  const pick = (candidates: number[]): number => candidates.reduce((best, n) => (
    Math.abs(n - targetChars) * 100 - n < Math.abs(best - targetChars) * 100 - best ? n : best
  ));
  const cpLen = (value: string): number => [...value].length;
  for (const raw of normalized.split(WORD_SENTENCE)) {
    let sentence = raw.trim();
    if (!sentence) continue;
    if (current && cpLen(current) + 1 + cpLen(sentence) > maxChars) {
      pieces.push(current);
      current = '';
    }
    while (cpLen(sentence) > maxChars) {
      // 按 Unicode 码点切，避免在 emoji 等代理对中间硬切（worker 编码孤立代理项会 HTTP 500）。
      const all = [...sentence];
      const window = all.slice(0, maxChars).join('');
      const floor = Math.min(12, targetChars);
      const punct: number[] = [];
      for (const m of window.matchAll(WORD_CLAUSE)) {
        const end = (m.index ?? 0) + m[0].length;
        const cpEnd = cpLen(window.slice(0, end));
        if (cpEnd >= floor) punct.push(cpEnd);
      }
      const spaces: number[] = [];
      for (const m of window.matchAll(WORD_SPACE)) {
        const at = m.index ?? 0;
        const cpAt = cpLen(window.slice(0, at));
        if (cpAt >= floor) spaces.push(cpAt);
      }
      const cut = punct.length ? pick(punct) : spaces.length ? pick(spaces) : maxChars;
      const head = all.slice(0, cut).join('').trim();
      if (head) pieces.push(head);
      sentence = all.slice(cut).join('').trim();
    }
    if (sentence) current = current ? `${current} ${sentence}`.trim() : sentence;
  }
  if (current) pieces.push(current);
  return pieces.filter((piece) => piece.trim());
}

/**
 * 按语言分段：中文/日文（及 auto 逐片判定）沿用既有规则——按 Unicode 码点切成约 ≤32 字
 * 片段（长句目标约 24 字、上限 32 字；优先自然标点/空白，最后硬切；连续句末标点/收尾引号
 * 并入前句，合并后以 worker 的 60 字上限封顶；纯标点返回空数组）；
 * 其余空格分词语言走 `splitSoftvoiceWords`（60/40 词边界，不拆单词）。
 */
export function splitSoftvoiceText(text: string, language?: SoftvoiceLang | 'auto'): string[] {
  if (language && language !== 'auto' && language !== 'zh' && language !== 'ja') {
    return splitSoftvoiceWords(text, 60, 40);
  }
  const chars = [...String(text ?? '')];
  if (!chars.length) return [];
  const MAX = 32;
  const TARGET = 24;
  const WORKER_MAX = 60;
  const PUNCT_ONLY = /^[\s\p{P}]+$/u;
  const rawSentences: string[][] = [];
  const enders = new Set(['。', '！', '？', '!', '?', '；', ';', '\n']);
  let cur: string[] = [];
  for (const ch of chars) {
    cur.push(ch);
    if (enders.has(ch)) { rawSentences.push(cur); cur = []; }
  }
  if (cur.length) rawSentences.push(cur);
  // 句末连续标点（！？、。。）与收尾引号/括号（」、』、））会跟着上一句，
  // 不能单独成一个纯标点片段（worker 会拒绝）；开头纯标点挂到第一句。
  const sentences: string[][] = [];
  let prefix: string[] = [];
  for (const sentence of rawSentences) {
    if (PUNCT_ONLY.test(sentence.join(''))) {
      if (sentences.length) sentences[sentences.length - 1]!.push(...sentence);
      else prefix.push(...sentence);
      continue;
    }
    sentences.push([...prefix, ...sentence]);
    prefix = [];
  }
  if (!sentences.length) return [];
  if (prefix.length) sentences[sentences.length - 1]!.push(...prefix);
  const clauses = new Set(['，', ',', '：', ':', '、', '。', '！', '？', '!', '?', '；', ';', '—', '…']);

  const pieces: string[] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (!current.length) return;
    const piece = current.join('');
    if (piece.trim()) pieces.push(piece);
    current = [];
  };
  const cutLong = (sentence: string[]): string[] => {
    const out: string[] = [];
    let rest = sentence;
    const minCut = Math.min(12, TARGET);
    while (rest.length > MAX) {
      let cut = 0;
      let bestScore = Infinity;
      for (let i = 1; i <= MAX; i++) {
        const ch = rest[i - 1]!;
        if (!(clauses.has(ch) || /\s/.test(ch))) continue;
        if (i < minCut) continue;
        const score = Math.abs(i - TARGET) * 100 - i;
        if (score < bestScore) { bestScore = score; cut = i; }
      }
      if (!cut) cut = MAX;
      // 切完只剩标点/空白：不单独成片（否则 worker 报「没有可念的文字」，
      // 强行多让一字还可能把单词截断），把整段 rest 并入这一片；
      // 超过 worker 的 60 字上限时截掉多余尾部标点（念不出来，避免整句 400）。
      if (PUNCT_ONLY.test(rest.slice(cut).join(''))) {
        const merged = rest.slice(0, Math.min(rest.length, WORKER_MAX)).join('');
        if (merged.trim()) out.push(merged);
        rest = [];
        break;
      }
      const left = rest.slice(0, cut).join('');
      if (left.trim() && !PUNCT_ONLY.test(left)) out.push(left);
      rest = rest.slice(cut);
    }
    if (rest.length && rest.join('').trim()) {
      const tail = rest.slice(0, Math.min(rest.length, WORKER_MAX)).join('');
      if (tail.trim() && !PUNCT_ONLY.test(tail)) out.push(tail);
    }
    return out;
  };

  for (const sentence of sentences) {
    if (sentence.length > MAX) {
      flush();
      for (const part of cutLong(sentence)) {
        if (part.trim()) pieces.push(part);
      }
      continue;
    }
    if (current.length + sentence.length > MAX) flush();
    current = current.concat(sentence);
  }
  flush();
  return pieces;
}

export interface SoftvoiceChunk extends PcmChunk {
  /** 这一段经历过 429 重试（世界层据此不记 RTF 样本）。 */
  retried?: boolean;
  /** 这一段的响应头 `X-Softvoice-Cache: hit`（整行任一段命中都不记 RTF）。 */
  cacheHit?: boolean;
}

/** 把 HTTP 响应里的 s16le/24k/mono 裸 PCM 字节流解成偶数字节对齐的 PcmChunk。 */
export async function* rawPcmChunks(
  body: AsyncIterable<Uint8Array>,
  sampleRate = 24_000,
): AsyncGenerator<PcmChunk> {
  let pending = Buffer.alloc(0);
  for await (const part of body) {
    const bytes = Buffer.from(part);
    pending = pending.length ? Buffer.concat([pending, bytes]) : bytes;
    const even = pending.length - (pending.length & 1);
    if (even > 0) {
      yield { sampleRate, pcm: Buffer.from(pending.subarray(0, even)) };
      pending = pending.subarray(even);
    }
  }
  // 最后一个奇数字节无法组成一个 s16 样本，丢弃（不把它塞进 PCM 造成错位）。
}

// ---------------------------------------------------------------- worker 参数与进程管理

/** SoftVoice 运行时枚举到的推理设备（Windows 为 Vulkan 设备，macOS 为单一 Metal 设备）。 */
export interface SoftvoiceDeviceInfo {
  index: number;
  name: string;
  kind?: string;
  vendorId?: number;
}

export interface SoftvoiceDeviceList {
  devices: SoftvoiceDeviceInfo[];
  problem: string | null;
}

const SOFTVOICE_WORKER_ENTRY = fileURLToPath(new URL('../vendor/softvoice/worker.py', import.meta.url));

/** 解析 worker --list-devices 的单行 JSON 输出；格式不对时返回空数组。 */
export function parseSoftvoiceDeviceList(output: string): SoftvoiceDeviceInfo[] {
  const lines = String(output ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as { devices?: unknown };
      if (!Array.isArray(parsed.devices)) continue;
      return parsed.devices.flatMap((raw) => {
        if (!raw || typeof raw !== 'object') return [];
        const d = raw as { index?: unknown; name?: unknown; kind?: unknown; vendorId?: unknown };
        const index = typeof d.index === 'number' ? d.index : Number(d.index);
        if (!Number.isInteger(index) || typeof d.name !== 'string' || !d.name.trim()) return [];
        return [{
          index,
          name: d.name.trim(),
          ...(typeof d.kind === 'string' ? { kind: d.kind } : {}),
          ...(typeof d.vendorId === 'number' ? { vendorId: d.vendorId } : {}),
        }];
      });
    } catch { /* 继续往上找 JSON 行 */ }
  }
  return [];
}

function softvoiceListArgs(root: string, workerEntry: string): string[] {
  return ['-I', '-X', 'utf8', workerEntry, '--list-devices', '--runtime', root];
}

const softvoiceListEnv = (): NodeJS.ProcessEnv => ({ ...process.env, PYTHONIOENCODING: 'utf-8' });

/** 同步枚举 SoftVoice 可用推理设备（面板配置下拉用；运行时不可用时返回空列表与原因）。 */
export function listSoftvoiceDevicesSync(root: string, opts: { workerEntry?: string; timeoutMs?: number } = {}): SoftvoiceDeviceList {
  const dir = String(root ?? '').trim();
  if (!dir) return { devices: [], problem: null };
  const report = inspectSoftvoiceRuntime(dir);
  if (!report.ok || !report.python) return { devices: [], problem: report.problem ?? 'SoftVoice 运行时不可用' };
  try {
    const out = execFileSync(report.python, softvoiceListArgs(dir, opts.workerEntry ?? SOFTVOICE_WORKER_ENTRY), {
      windowsHide: true, timeout: opts.timeoutMs ?? 15_000, encoding: 'utf8', env: softvoiceListEnv(),
    });
    const devices = parseSoftvoiceDeviceList(out);
    return { devices, problem: devices.length ? null : '没有检测到可用的推理设备' };
  } catch (err) {
    const stdout = (err as { stdout?: unknown }).stdout;
    if (typeof stdout === 'string') {
      const devices = parseSoftvoiceDeviceList(stdout);
      if (devices.length) return { devices, problem: null };
    }
    return { devices: [], problem: err instanceof Error ? err.message : String(err) };
  }
}

/** 异步枚举 SoftVoice 可用推理设备（面板后台刷新用）。 */
export function listSoftvoiceDevices(root: string, opts: { workerEntry?: string; timeoutMs?: number } = {}): Promise<SoftvoiceDeviceList> {
  const dir = String(root ?? '').trim();
  if (!dir) return Promise.resolve({ devices: [], problem: null });
  const report = inspectSoftvoiceRuntime(dir);
  if (!report.ok || !report.python) return Promise.resolve({ devices: [], problem: report.problem ?? 'SoftVoice 运行时不可用' });
  return new Promise((resolve) => {
    execFile(
      report.python!,
      softvoiceListArgs(dir, opts.workerEntry ?? SOFTVOICE_WORKER_ENTRY),
      { windowsHide: true, timeout: opts.timeoutMs ?? 15_000, encoding: 'utf8', env: softvoiceListEnv() },
      (err, stdout) => {
        const devices = parseSoftvoiceDeviceList(String(stdout ?? ''));
        if (devices.length) { resolve({ devices, problem: null }); return; }
        resolve({ devices: [], problem: err ? err.message : '没有检测到可用的推理设备' });
      },
    );
  });
}

export interface SoftvoiceStartSpec {
  dir: string;
  /** 面板/世界层记录的音色 key；空 = 内置。 */
  voiceKey?: string;
  /** 自建音色包目录；空 = 运行时内置 soft-child-design-2。 */
  voicePackDir?: string | null;
  /** 运行时配置为空时可用于显式指定推理设备名（Windows 为 Vulkan 设备，macOS 为 Metal 设备）。 */
  device?: string;
  refPadFrames?: number;
  flashAttention?: boolean;
  cache?: boolean;
  gateMode?: 'fast' | 'stable';
  headTrimMs?: number;
  /** 模型/DLL 校验回执缓存目录（插件数据目录，不写只读运行时目录）；空 = 不缓存。 */
  verifyCacheDir?: string;
  /** 当前音色的情绪参考清单（manifest.json）；空 = 没有情绪参考。 */
  emotionsManifest?: string | null;
  /** 情绪清单指纹（仅用于判断是否该重载 worker）。 */
  emotionsDigest?: string;
  /** 覆盖 worker 入口；测试时可指向假 worker。 */
  workerEntry?: string;
}

export interface SoftvoiceHealth {
  ready?: boolean;
  phase?: string;
  voice?: {
    key?: string; name?: string; sha256?: string; frames?: number;
    emotions?: Array<{ id?: string; name?: string; frames?: number }>;
  };
  sampleRate?: number;
  language?: string[];
  backend?: string;
  fast?: { refPadFrames?: number; flashAttention?: boolean };
  cache?: { enabled?: boolean; bytes?: number; maxBytes?: number };
  gate?: string;
  problem?: string;
  device?: string;
  deviceType?: string;
  devices?: SoftvoiceDeviceInfo[];
  [key: string]: unknown;
}

export interface SoftvoiceServerState {
  phase: 'stopped' | 'starting' | 'ready' | 'switching' | 'error';
  url: string | null;
  pid: number | null;
  detail: string | null;
  startMs: number | null;
  voiceKey: string;
  voiceName: string | null;
  frames: number | null;
}

export interface SoftvoiceSnapshot extends SoftvoiceServerState {
  health: SoftvoiceHealth | null;
  tail: string[];
}

export interface SoftvoiceServerDeps {
  fetch?: typeof fetch;
  freePort?: () => Promise<number>;
  /** 测试可替换进程启动方式；默认 spawn(python, args, ...)。 */
  launch?: (file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;
  workerEntry?: string;
  pollMs?: number;
  readyTimeoutMs?: number;
}

export class SoftvoiceError extends Error {
  status: number | null;
  retried: boolean;
  deterministic: boolean;
  code: string;
  constructor(message: string, opts: { status?: number | null; retried?: boolean; deterministic?: boolean; code?: string } = {}) {
    super(message);
    this.name = 'SoftvoiceError';
    this.status = opts.status ?? null;
    this.retried = opts.retried ?? false;
    this.deterministic = opts.deterministic ?? false;
    this.code = opts.code ?? '';
  }
}

const clampNumber = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

export function softvoiceWorkerArgs(
  spec: SoftvoiceStartSpec,
  port: number,
  token: string,
  workerEntry: string,
): string[] {
  const pad = clampNumber(spec.refPadFrames, 0, 16, 8);
  const headTrim = clampNumber(spec.headTrimMs, 0, 40, 8);
  const gate = spec.gateMode === 'stable' ? 'stable' : 'fast';
  const args = [
    '-I', '-X', 'utf8', '-u', workerEntry,
    '--runtime', spec.dir,
    '--voice-pack', spec.voicePackDir ?? '',
    '--port', String(port),
    '--token', token,
    '--ref-pad-frames', String(pad),
    '--flash-attention', spec.flashAttention === true ? '1' : '0',
    '--cache', spec.cache === true ? '1' : '0',
    '--gate', gate,
    '--head-trim-ms', String(headTrim),
  ];
  if (spec.verifyCacheDir?.trim()) args.push('--verify-cache', spec.verifyCacheDir.trim());
  if (spec.emotionsManifest?.trim()) args.push('--emotions-manifest', spec.emotionsManifest.trim());
  if (spec.device?.trim()) args.push('--device', spec.device.trim());
  return args;
}

/** 运行中 spec 的指纹：目录、音色、设备与低延迟参数任一变化都要重载 worker。 */
export function softvoiceSpecFingerprint(spec: SoftvoiceStartSpec): string {
  const normalized = {
    cache: spec.cache === true,
    device: (spec.device ?? '').trim(),
    dir: resolve(spec.dir.trim()),
    emotionsDigest: spec.emotionsDigest ?? '',
    emotionsManifest: spec.emotionsManifest ? resolve(spec.emotionsManifest) : '',
    flashAttention: spec.flashAttention === true,
    gateMode: spec.gateMode === 'stable' ? 'stable' : 'fast',
    headTrimMs: clampNumber(spec.headTrimMs, 0, 40, 8),
    refPadFrames: clampNumber(spec.refPadFrames, 0, 16, 8),
    voiceKey: spec.voiceKey || 'builtin',
    voicePackDir: spec.voicePackDir ? resolve(spec.voicePackDir) : '',
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/** 去掉音色/情绪参考字段后的指纹：两者相同即可热切换参考，不需要重启 worker。 */
function softvoiceEngineFingerprint(spec: SoftvoiceStartSpec): string {
  return softvoiceSpecFingerprint({
    ...spec,
    voiceKey: '',
    voicePackDir: '',
    emotionsManifest: '',
    emotionsDigest: '',
  });
}

/**
 * 从 old 切到 next 能否走 worker 热切换（不重启进程）：
 * 只允许基础音色/参考包、情绪清单及其指纹变化；目录、设备、低延迟等引擎参数变化仍需重载。
 */
export function softvoiceCanHotSwitch(oldSpec: SoftvoiceStartSpec, nextSpec: SoftvoiceStartSpec): boolean {
  return softvoiceEngineFingerprint(oldSpec) === softvoiceEngineFingerprint(nextSpec);
}

const wait = (ms: number) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

function abortError(): Error {
  const err = new Error('SoftVoice 请求已取消');
  err.name = 'AbortError';
  return err;
}

function delayAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    timer.unref?.();
    const onAbort = () => { clearTimeout(timer); cleanup(); reject(abortError()); };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function bearer(token: string): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

function parseRetryAfterMs(res: Response, bodyText: string, attempt: number): number {
  let fromBody = NaN;
  try {
    const parsed = JSON.parse(bodyText) as { retryAfterMs?: unknown };
    if (typeof parsed.retryAfterMs === 'number' && Number.isFinite(parsed.retryAfterMs)) fromBody = parsed.retryAfterMs;
  } catch { /* 不是 JSON 就退回 header / 指数退避 */ }
  if (Number.isFinite(fromBody)) return Math.max(0, fromBody);
  const header = res.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  }
  return 150 * 2 ** attempt;
}

export class SoftvoiceServer {
  private child: ChildProcess | null = null;
  private st: SoftvoiceServerState = {
    phase: 'stopped', url: null, pid: null, detail: null, startMs: null, voiceKey: 'builtin', voiceName: null, frames: null,
  };
  private tail: string[] = [];
  private starting: Promise<void> | null = null;
  private generation = 0;
  private token = '';
  private health: SoftvoiceHealth | null = null;
  private lifecycle = new AbortController();
  private busy = false;
  private waiters: Array<{
    admit: () => void;
    reject: (err: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  private readonly fetchImpl: typeof fetch;
  private readonly freePortImpl: () => Promise<number>;
  private readonly launchImpl?: SoftvoiceServerDeps['launch'];
  private readonly defaultWorkerEntry: string;
  private readonly pollMs: number;
  private readonly readyTimeoutMs: number;

  constructor(private readonly log: Logger, private readonly onExit: (detail: string) => void = () => {}, deps: SoftvoiceServerDeps = {}) {
    this.fetchImpl = deps.fetch ?? fetch;
    this.freePortImpl = deps.freePort ?? freePort;
    this.launchImpl = deps.launch;
    this.defaultWorkerEntry = deps.workerEntry ?? fileURLToPath(new URL('../vendor/softvoice/worker.py', import.meta.url));
    this.pollMs = deps.pollMs ?? 300;
    this.readyTimeoutMs = deps.readyTimeoutMs ?? 180_000;
  }

  state(): SoftvoiceServerState {
    return { ...this.st };
  }

  snapshot(): SoftvoiceSnapshot {
    return { ...this.st, health: this.health ? { ...this.health } : null, tail: [...this.tail] };
  }

  output(): string[] {
    return [...this.tail];
  }

  healthState(): SoftvoiceHealth | null {
    return this.health ? { ...this.health } : null;
  }

  start(spec: SoftvoiceStartSpec): Promise<void> {
    if (this.starting) return this.starting;
    if (this.child && this.st.phase !== 'error' && this.st.phase !== 'stopped') return Promise.resolve();
    this.starting = this.launch(spec)
      .catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        await this.stop();
        const detail = `${message}${this.tail.length ? `（${this.tail.slice(-2).join(' | ')}）` : ''}`;
        this.st = { ...this.st, phase: 'error', url: null, pid: null, detail, startMs: null };
        this.log.warn('SoftVoice worker 启动失败', { err: message, tail: this.tail.slice(-5) });
        this.onExit(detail);
      })
      .finally(() => { this.starting = null; });
    return this.starting;
  }

  private line(chunk: Buffer): void {
    for (const raw of chunk.toString('utf8').split(/\r?\n/)) {
      const text = raw.trim();
      if (!text) continue;
      this.tail.push(text);
      if (this.tail.length > 40) this.tail.shift();
      if (this.st.phase === 'starting') this.st.detail = text.slice(0, 200);
    }
  }

  private async launch(spec: SoftvoiceStartSpec): Promise<void> {
    const started = Date.now();
    this.tail = [];
    this.health = null;
    const report = inspectSoftvoiceRuntime(spec.dir);
    if (!report.ok || !report.python) throw new Error(report.problem ?? 'SoftVoice 完整运行时目录无效');
    const root = report.root;
    const port = await this.freePortImpl();
    const token = randomBytes(24).toString('hex');
    const url = `http://127.0.0.1:${port}`;
    const workerEntry = spec.workerEntry || this.defaultWorkerEntry;
    const args = softvoiceWorkerArgs({ ...spec, dir: root }, port, token, workerEntry);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONUNBUFFERED: '1',
      HF_HUB_OFFLINE: '1',
      OPENBLAS_NUM_THREADS: '1',
    };
    const gen = ++this.generation;
    this.lifecycle = new AbortController();
    this.token = token;
    this.st = {
      phase: 'starting', url, pid: null, detail: '正在启动 SoftVoice worker…', startMs: null,
      voiceKey: spec.voiceKey || 'builtin', voiceName: null, frames: null,
    };
    this.log.info('SoftVoice worker 正在启动', { dir: root, port, voiceKey: this.st.voiceKey });

    const spawnOpts: SpawnOptions = {
      cwd: root,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    };
    const child = this.launchImpl
      ? this.launchImpl(report.python, args, { cwd: root, env })
      : spawn(report.python, args, spawnOpts);
    this.child = child;
    this.st.pid = child.pid ?? null;
    child.stdout?.on('data', (chunk: Buffer) => { if (gen === this.generation) this.line(chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { if (gen === this.generation) this.line(chunk); });
    child.on('error', (err) => {
      if (gen !== this.generation || this.child !== child) return;
      this.child = null;
      const detail = `SoftVoice worker 启动出错：${err.message}`;
      this.st = { ...this.st, phase: 'error', url: null, pid: null, detail, startMs: null };
      this.onExit(detail);
    });
    child.on('exit', (code) => {
      if (gen !== this.generation || this.child !== child) return;
      this.child = null;
      const last = this.tail.slice(-3).join(' | ');
      const detail = `SoftVoice worker 退出(${code})${last ? `：${last}` : ''}`;
      this.st = { ...this.st, phase: 'error', url: null, pid: null, detail, startMs: null };
      this.log.warn('SoftVoice worker 退出', { code, tail: this.tail.slice(-10) });
      this.onExit(detail);
    });

    while (this.child === child && Date.now() - started < this.readyTimeoutMs) {
      if (gen !== this.generation) return;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`SoftVoice worker 启动后立即退出（${child.exitCode ?? child.signalCode}）`);
      }
      try {
        const res = await this.fetchImpl(`${url}/health`, {
          headers: bearer(token),
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) {
          const body = await res.json().catch(() => null) as SoftvoiceHealth | null;
          if (gen !== this.generation || this.child !== child) return;
          if (body) {
            this.health = body;
            if (body.problem) this.st.detail = String(body.problem).slice(0, 200);
            else if (body.phase && body.phase !== 'ready') this.st.detail = String(body.phase);
            if (body.ready === true && (!body.phase || body.phase === 'ready')) {
              this.st = {
                phase: 'ready', url, pid: child.pid ?? null, detail: null,
                startMs: Date.now() - started,
                voiceKey: body.voice?.key ?? (spec.voiceKey || 'builtin'),
                voiceName: body.voice?.name ?? null,
                frames: typeof body.voice?.frames === 'number' ? body.voice.frames : null,
              };
              this.log.info('SoftVoice worker 就绪', { url, voice: this.st.voiceKey, ms: this.st.startMs });
              return;
            }
          }
        } else if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => {});
          throw new SoftvoiceError('SoftVoice worker 令牌校验失败（401/403）', { status: res.status, deterministic: true });
        } else {
          await res.body?.cancel().catch(() => {});
        }
      } catch (err) {
        if (err instanceof SoftvoiceError) throw err;
        if (gen !== this.generation) return;
      }
      await wait(this.pollMs);
    }
    if (this.child === child && gen === this.generation) {
      throw new Error(`SoftVoice worker ${Math.round(this.readyTimeoutMs / 1000)} 秒内没有就绪`);
    }
  }

  private killChild(child: ChildProcess): Promise<void> {
    const pid = child.pid;
    if (!pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; resolve(); };
      child.once('exit', finish);
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => { try { child.kill(); } catch { /* 已退出 */ } });
      } else {
        try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } }
        setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* 已退出 */ } }, 3000).unref();
      }
      setTimeout(finish, 5000).unref();
    });
  }

  private rejectWaiters(err: Error): void {
    for (const w of this.waiters.splice(0)) {
      if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
      try { w.reject(err); } catch { /* 忽略 */ }
    }
  }

  async stop(): Promise<void> {
    this.generation += 1;
    const child = this.child;
    this.child = null;
    this.lifecycle.abort();
    this.rejectWaiters(new SoftvoiceError('SoftVoice worker 已停止', { code: 'stopped' }));
    this.health = null;
    const voiceKey = this.st.voiceKey;
    this.st = { phase: 'stopped', url: null, pid: null, detail: null, startMs: null, voiceKey, voiceName: null, frames: null };
    if (child) await this.killChild(child);
  }

  async reload(spec: SoftvoiceStartSpec): Promise<void> {
    await this.stop();
    await this.start(spec);
  }

  /**
   * 运行中热切换基础参考与情绪清单（不重启 worker）：走带鉴权的 /v1/voice/switch；
   * 失败抛错且 worker 保留旧参考。切换期间复用本地串行队列，不会与正在合成的请求并发。
   */
  async switchVoice(patch: { voiceKey?: string; voicePackDir?: string | null; emotionsManifest?: string | null }): Promise<void> {
    const url = this.st.url;
    const token = this.token;
    if (!url || this.st.phase !== 'ready') throw new SoftvoiceError('SoftVoice 服务尚未就绪', { code: 'unavailable' });
    const gen = this.generation;
    const child = this.child;
    const release = await this.acquire();
    try {
      const { signal, cleanup } = this.combinedSignal();
      let res: Response;
      try {
        res = await this.fetchImpl(`${url}/v1/voice/switch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...bearer(token) },
          body: JSON.stringify({
            voiceKey: patch.voiceKey ?? '',
            voicePackDir: patch.voicePackDir ?? '',
            emotionsManifest: patch.emotionsManifest ?? '',
          }),
          signal,
        });
      } catch (err) {
        cleanup();
        if (signal.aborted) throw new SoftvoiceError('SoftVoice 切换参考已取消', { code: 'aborted' });
        const message = err instanceof Error ? err.message : String(err);
        throw new SoftvoiceError(`SoftVoice 切换参考失败：${message}`, { code: 'connection' });
      }
      let text = '';
      try {
        text = await res.text();
      } finally {
        cleanup();
      }
      if (!res.ok) {
        let message = `SoftVoice HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
          const detail = typeof parsed.error === 'string' ? parsed.error : typeof parsed.message === 'string' ? parsed.message : '';
          if (detail) message = detail;
        } catch {
          if (text.trim()) message = text.trim().slice(0, 200);
        }
        throw new SoftvoiceError(message, {
          status: res.status,
          deterministic: res.status === 400 || res.status === 401 || res.status === 403 || res.status === 503,
          code: res.status === 400 ? 'bad-request' : `http-${res.status}`,
        });
      }
      if (this.generation !== gen || this.child !== child || this.st.phase !== 'ready') {
        throw new SoftvoiceError('SoftVoice worker 已停止', { code: 'stopped' });
      }
      let voice: SoftvoiceHealth['voice'] | undefined;
      try {
        const body = JSON.parse(text) as { voice?: SoftvoiceHealth['voice'] };
        if (body && typeof body === 'object' && body.voice && typeof body.voice === 'object') voice = body.voice;
      } catch { /* 响应体解析失败时用请求值兜底 */ }
      const key = typeof voice?.key === 'string' && voice.key ? voice.key : (patch.voiceKey || this.st.voiceKey || 'builtin');
      this.st = {
        ...this.st,
        phase: 'ready',
        voiceKey: key,
        voiceName: typeof voice?.name === 'string' ? voice.name : null,
        frames: typeof voice?.frames === 'number' ? voice.frames : null,
      };
      if (this.health) this.health = { ...this.health, ...(voice ? { voice } : {}) };
      this.log.info('SoftVoice 参考热切换成功', { voice: key });
    } finally {
      release();
    }
  }

  /** 串行获取唯一的 HTTP 通道；取消等待中的请求会立刻结束。 */
  private acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const admit = (): void => {
        this.busy = true;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.busy = false;
          const next = this.waiters.shift();
          if (next) {
            if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
            next.admit();
          }
        });
      };
      if (!this.busy && this.waiters.length === 0) { admit(); return; }
      const waiter: { admit: () => void; reject: (err: unknown) => void; signal?: AbortSignal; onAbort?: () => void } = {
        admit, reject: (err) => reject(err as Error), signal,
      };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(abortError());
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private combinedSignal(signal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    const onLifecycle = () => controller.abort();
    const onExternal = () => controller.abort();
    if (this.lifecycle.signal.aborted) controller.abort();
    else this.lifecycle.signal.addEventListener('abort', onLifecycle, { once: true });
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternal, { once: true });
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        this.lifecycle.signal.removeEventListener('abort', onLifecycle);
        signal?.removeEventListener('abort', onExternal);
      },
    };
  }

  private async *requestPiece(piece: string, lang: SoftvoiceLang, signal?: AbortSignal, emotion?: string): AsyncGenerator<SoftvoiceChunk> {
    const url = this.st.url;
    const token = this.token;
    if (!url || this.st.phase !== 'ready') throw new SoftvoiceError('SoftVoice 服务尚未就绪', { code: 'unavailable' });
    const body = JSON.stringify({
      input: piece, language: lang, stream: true, response_format: 'pcm',
      ...(emotion?.trim() ? { emotion: emotion.trim() } : {}),
    });
    let retried = false;
    for (let attempt = 0; ; attempt++) {
      const { signal: linked, cleanup } = this.combinedSignal(signal);
      let res: Response;
      try {
        res = await this.fetchImpl(`${url}/v1/audio/speech`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...bearer(token) },
          body,
          signal: linked,
        });
      } catch (err) {
        cleanup();
        if (signal?.aborted || linked.aborted) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new SoftvoiceError(`SoftVoice 连接失败：${message}`, { code: 'connection', retried });
      }
      if (res.status === 429) {
        const text = await res.text().catch(() => '');
        cleanup();
        if (attempt >= 3) {
          throw new SoftvoiceError('SoftVoice 语音引擎忙（429），重试后仍未空闲', { status: 429, retried: true, code: 'busy' });
        }
        retried = true;
        await delayAbort(parseRetryAfterMs(res, text, attempt), signal);
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        cleanup();
        let message = `SoftVoice HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
          const detail = typeof parsed.error === 'string' ? parsed.error : typeof parsed.message === 'string' ? parsed.message : '';
          if (detail) message = detail;
        } catch {
          if (text.trim()) message = text.trim().slice(0, 200);
        }
        throw new SoftvoiceError(message, {
          status: res.status,
          retried,
          deterministic: res.status === 400 || res.status === 401 || res.status === 403 || res.status === 503,
          code: res.status === 400 ? 'bad-request' : res.status === 503 ? 'unavailable' : `http-${res.status}`,
        });
      }
      const rate = Number(res.headers.get('x-softvoice-sample-rate') ?? 24_000);
      const sampleRate = Number.isFinite(rate) && rate > 0 ? rate : 24_000;
      const cacheHit = res.headers.get('x-softvoice-cache')?.toLowerCase() === 'hit';
      if (!res.body) {
        cleanup();
        throw new SoftvoiceError('SoftVoice 回应为空（缺少音频流）', { code: 'empty' });
      }
      try {
        for await (const chunk of rawPcmChunks(res.body as unknown as AsyncIterable<Uint8Array>, sampleRate)) {
          const out: SoftvoiceChunk = cacheHit ? { ...chunk, cacheHit: true } : chunk;
          yield retried ? { ...out, retried: true } : out;
        }
      } finally {
        cleanup();
      }
      return;
    }
  }

  /**
   * 分句后逐段串行请求 worker；每段响应为裸 s16le/24k/mono PCM。
   * 同一时间整个 server 只发一个 `/v1/audio/speech`；429 自动重试并标记。
   */
  async *synthesize(text: string, setting: SpeechLang | string = 'zh', signal?: AbortSignal, emotion?: string): AsyncGenerator<SoftvoiceChunk> {
    const explicit = normalizeSoftvoiceLang(setting);
    const pieces = splitSoftvoiceText(text, explicit ?? (setting === 'auto' ? 'auto' : undefined));
    if (!pieces.length) throw new Error('没有可念的文字');
    for (const piece of pieces) {
      const lang = softvoiceLangFor(piece, setting);
      const release = await this.acquire(signal);
      try {
        yield* this.requestPiece(piece, lang, signal, emotion);
      } finally {
        release();
      }
    }
  }
}
