import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { SOFTVOICE_COMPLETE_RUNTIME, SOFTVOICE_DOWNLOAD_BYTES, SOFTVOICE_LEGACY_DOWNLOAD_BYTES, SOFTVOICE_MAC_RUNTIME, SOFTVOICE_PORTABLE_DOWNLOAD_BYTES, softvoiceMacRuntimePublished } from '../src/catalog.ts';
import { SoftvoiceJob, softvoiceFullRuntimeConfig, softvoicePortableRuntimeConfig } from '../src/softvoice-install.ts';
import {
  SoftvoiceServer,
  SoftvoiceUnsupportedLanguage,
  createSoftvoicePack,
  detectSoftvoiceRefLang,
  importSoftvoiceZip,
  inspectSoftvoiceRuntime,
  listSoftvoicePacks,
  listSoftvoicePresets,
  rawPcmChunks,
  readSoftvoicePack,
  removeSoftvoicePack,
  softvoiceCanHotSwitch,
  softvoiceLangFor,
  softvoicePackKey,
  parseSoftvoiceDeviceList,
  softvoicePathProblem,
  softvoicePlatformProblem,
  softvoicePlatformSupported,
  softvoiceSpecFingerprint,
  softvoiceWorkerArgs,
  splitSoftvoiceText,
  validateSoftvoiceWav,
} from '../src/softvoice.ts';

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function wav(opts: { seconds?: number; rate?: number; channels?: number; bits?: number; format?: number; peak?: number } = {}): Buffer {
  const seconds = opts.seconds ?? 5;
  const rate = opts.rate ?? 24_000;
  const channels = opts.channels ?? 1;
  const bits = opts.bits ?? 16;
  const format = opts.format ?? 1;
  const peak = opts.peak ?? 1000;
  const sampleCount = Math.round(seconds * rate) * channels;
  const bytesPerSample = Math.max(1, Math.floor(bits / 8));
  const data = Buffer.alloc(sampleCount * bytesPerSample);
  for (let i = 0; i < sampleCount; i++) {
    const value = i % 2 === 0 ? peak : -peak;
    if (bits === 16) data.writeInt16LE(format === 1 ? value : 0, i * 2);
    else data[i] = value & 0xff;
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(format, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * channels * bytesPerSample, 28);
  head.writeUInt16LE(channels * bytesPerSample, 32);
  head.writeUInt16LE(bits, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** 生成可指定采样率/声道/位深/编码的 WAV，用来验证自动转换。 */
function makeWav(opts: {
  seconds?: number; rate?: number; channels?: number; bits?: number; format?: number;
  amplitude?: number; freq?: number;
} = {}): Buffer {
  const seconds = opts.seconds ?? 4;
  const rate = opts.rate ?? 24_000;
  const channels = opts.channels ?? 1;
  const bits = opts.bits ?? 16;
  const format = opts.format ?? 1;
  const amplitude = opts.amplitude ?? 0.5;
  const freq = opts.freq ?? 440;
  const bytesPer = bits / 8;
  const frames = Math.round(seconds * rate);
  const data = Buffer.alloc(frames * channels * bytesPer);
  let off = 0;
  for (let i = 0; i < frames; i++) {
    const v = amplitude * Math.sin((2 * Math.PI * freq * i) / rate);
    for (let c = 0; c < channels; c++) {
      if (format === 3 && bits === 32) data.writeFloatLE(v, off);
      else if (format === 3 && bits === 64) data.writeDoubleLE(v, off);
      else if (format === 1 && bits === 8) data.writeUInt8(Math.round((v + 1) * 127.5), off);
      else if (format === 1 && bits === 16) data.writeInt16LE(Math.round(v * 32767), off);
      else if (format === 1 && bits === 24) {
        const n = Math.round(v * 8388607);
        data.writeUInt8(n & 0xff, off);
        data.writeUInt8((n >> 8) & 0xff, off + 1);
        data.writeUInt8((n >> 16) & 0xff, off + 2);
      } else if (format === 1 && bits === 32) data.writeInt32LE(Math.round(v * 2147483647), off);
      else data.writeInt16LE(Math.round(v * 32767), off);
      off += bytesPer;
    }
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(format, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * channels * bytesPer, 28);
  head.writeUInt16LE(channels * bytesPer, 32);
  head.writeUInt16LE(bits, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function crc32(buf: Buffer): number {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let c = 0xffffffff;
  for (const byte of buf) c = table[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(entries: Array<{ name: string; data: Buffer; method?: number; flags?: number; externalAttr?: number; crc?: number; uncompressedSize?: number }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const method = e.method ?? 0;
    const name = Buffer.from(e.name, 'utf8');
    const compressed = method === 8 ? deflateRawSync(e.data) : e.data;
    const crc = e.crc ?? crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.flags ?? 0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(e.uncompressedSize ?? e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.flags ?? 0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(e.uncompressedSize ?? e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(e.externalAttr ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function packZip(opts: { wav?: Buffer; manifest?: Record<string, unknown>; method?: number; extra?: Array<{ name: string; data: Buffer }> } = {}): Buffer {
  const audio = opts.wav ?? wav();
  const manifest = opts.manifest ?? {
    format: 'local-voice-pack',
    version: 1,
    id: 'xiaoyu',
    name: '小雨',
    language: 'Chinese',
    referenceText: '今天也辛苦啦，先休息一小会儿，我会乖乖等你。',
    sha256: sha256(audio),
  };
  return makeZip([
    { name: 'voice.json', data: Buffer.from(JSON.stringify(manifest), 'utf8'), method: opts.method ?? 8 },
    { name: 'reference.wav', data: audio, method: opts.method ?? 8 },
    ...(opts.extra ?? []),
  ]);
}

function runtimeDir(opts: { speechOnly?: boolean; missingModel?: boolean; python?: boolean } = {}): string {
  const root = tempDir('softvoice-rt-');
  const cfg: Record<string, unknown> = {
    dll: 'native/libqwen.dll',
    model: 'models/qwen-talker.gguf',
    codec: 'models/qwen-tokenizer.gguf',
    dllSha256: '0'.repeat(64),
    kvContext: 1024,
    compactGraphs: true,
    streamTextEmbedding: true,
    adaptiveKv: true,
  };
  if (opts.speechOnly) cfg.speechOnly = { format: 1, hashes: { model: 'a', codec: 'b' } };
  writeFileSync(join(root, 'native-runtime.json'), JSON.stringify(cfg));
  mkdirSync(join(root, 'native'), { recursive: true });
  mkdirSync(join(root, 'models'), { recursive: true });
  writeFileSync(join(root, 'native', 'libqwen.dll'), 'dll');
  if (!opts.missingModel) {
    writeFileSync(join(root, 'models', 'qwen-talker.gguf'), 'model');
    writeFileSync(join(root, 'models', 'qwen-tokenizer.gguf'), 'codec');
  }
  if (opts.python !== false) {
    mkdirSync(join(root, '.runtime-native', 'venv', 'Scripts'), { recursive: true });
    writeFileSync(join(root, '.runtime-native', 'venv', 'Scripts', 'python.exe'), 'py');
  }
  return root;
}

function macRuntimeDir(opts: { missingDylib?: boolean; python?: boolean; subdir?: string } = {}): string {
  const root = opts.subdir ? join(tempDir('softvoice-mac-rt-'), opts.subdir) : tempDir('softvoice-mac-rt-');
  mkdirSync(root, { recursive: true });
  const cfg: Record<string, unknown> = {
    dylib: 'native/libqwen.dylib',
    model: 'models/qwen-talker.gguf',
    codec: 'models/qwen-tokenizer.gguf',
    dylibSha256: '0'.repeat(64),
    kvContext: 1024,
    compactGraphs: true,
    streamTextEmbedding: true,
    adaptiveKv: true,
  };
  writeFileSync(join(root, 'native-runtime.json'), JSON.stringify(cfg));
  mkdirSync(join(root, 'native'), { recursive: true });
  mkdirSync(join(root, 'models'), { recursive: true });
  if (!opts.missingDylib) writeFileSync(join(root, 'native', 'libqwen.dylib'), 'dylib');
  writeFileSync(join(root, 'models', 'qwen-talker.gguf'), 'model');
  writeFileSync(join(root, 'models', 'qwen-tokenizer.gguf'), 'codec');
  if (opts.python !== false) {
    mkdirSync(join(root, '.runtime-native', 'venv', 'bin'), { recursive: true });
    writeFileSync(join(root, '.runtime-native', 'venv', 'bin', 'python3'), 'py');
  }
  return root;
}

describe('SoftVoice 平台判定', () => {
  it('默认参数按 process.platform/arch 走 macOS Apple Silicon 的 dylib 布局', () => {
    const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const archDesc = Object.getOwnPropertyDescriptor(process, 'arch')!;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
    try {
      const root = macRuntimeDir();
      const report = inspectSoftvoiceRuntime(root);
      expect(report.ok).toBe(true);
      expect(report.dll).toContain('libqwen.dylib');
      expect(softvoicePlatformSupported()).toBe(true);
      expect(softvoicePlatformProblem()).toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', platformDesc);
      Object.defineProperty(process, 'arch', archDesc);
    }
  });

  it('Windows 与 Apple Silicon Mac 支持，Intel Mac 与其它平台给出明确原因', () => {
    expect(softvoicePlatformSupported('win32', 'x64')).toBe(true);
    expect(softvoicePlatformSupported('darwin', 'arm64')).toBe(true);
    expect(softvoicePlatformSupported('darwin', 'x64')).toBe(false);
    expect(softvoicePlatformSupported('linux', 'x64')).toBe(false);
    expect(softvoicePlatformProblem('win32', 'x64')).toBeNull();
    expect(softvoicePlatformProblem('darwin', 'arm64')).toBeNull();
    expect(softvoicePlatformProblem('darwin', 'x64')).toContain('Apple Silicon');
    expect(softvoicePlatformProblem('linux', 'x64')).toContain('Windows');
  });
});

describe('SoftVoice 运行时检查', () => {
  it('完整运行时（无 speechOnly）可识别并找到 Python 与模型', () => {
    const root = runtimeDir();
    writeFileSync(join(root, 'portable-manifest.json'), JSON.stringify({ version: '0.5.8' }));
    const report = inspectSoftvoiceRuntime(root, 'win32');
    expect(report.ok).toBe(true);
    expect(report.full).toBe(true);
    expect(report.problem).toBeNull();
    expect(report.python).toContain('python.exe');
    expect(report.version).toBe('0.5.8');
    expect(report.models).toBe(join(root, 'models'));
  });

  it('托管安装的便携运行时（speechOnly）可识别为固定音色运行时，不再是完整版', () => {
    const report = inspectSoftvoiceRuntime(runtimeDir({ speechOnly: true }), 'win32');
    expect(report.ok).toBe(true);
    expect(report.full).toBe(false);
    expect(report.speechOnly).toBe(true);
    expect(report.problem).toBeNull();
  });

  it('缺模型、缺 Python、dir 不存在、不支持平台都给明确原因', () => {
    expect(inspectSoftvoiceRuntime(runtimeDir({ missingModel: true }), 'win32').problem).toContain('缺文件');
    expect(inspectSoftvoiceRuntime(runtimeDir({ python: false }), 'win32').problem).toContain('Python');
    expect(inspectSoftvoiceRuntime(join(tempDir('softvoice-none-'), 'nope'), 'win32').problem).toContain('目录不存在');
    expect(inspectSoftvoiceRuntime(runtimeDir(), 'darwin', 'x64').problem).toContain('Apple Silicon');
    expect(inspectSoftvoiceRuntime(runtimeDir(), 'linux', 'x64').problem).toContain('Windows');
  });

  it('macOS Apple Silicon 识别自备 dylib 运行时并给出缺文件原因', () => {
    const root = macRuntimeDir();
    const report = inspectSoftvoiceRuntime(root, 'darwin', 'arm64');
    expect(report.ok).toBe(true);
    expect(report.full).toBe(true);
    expect(report.problem).toBeNull();
    expect(report.python).toContain(join('bin', 'python3'));
    expect(report.dll).toContain('libqwen.dylib');
    expect(report.models).toBe(join(root, 'models'));
    expect(inspectSoftvoiceRuntime(macRuntimeDir({ python: false }), 'darwin', 'arm64').problem).toContain('bin/python3');
    expect(inspectSoftvoiceRuntime(macRuntimeDir({ missingDylib: true }), 'darwin', 'arm64').problem).toContain('libqwen.dylib');
    // macOS 的 dylib/Python 能处理 Unicode 路径；Windows 仍拒绝
    expect(inspectSoftvoiceRuntime(macRuntimeDir({ subdir: '中文目录' }), 'darwin', 'arm64').ok).toBe(true);
    expect(inspectSoftvoiceRuntime(macRuntimeDir({ subdir: '中文目录' }), 'win32', 'x64').problem).toContain('中文');
  });

  it('macOS 只认 native-runtime.json，不接受只有 portable-manifest 的 Windows 便携包', () => {
    const root = tempDir('softvoice-mac-portable-');
    writeFileSync(join(root, 'portable-manifest.json'), JSON.stringify({
      version: '0.5.8',
      runtime: { dll: 'native/libqwen.dll', model: 'models/talker.gguf', codec: 'models/codec.gguf' },
    }));
    const report = inspectSoftvoiceRuntime(root, 'darwin', 'arm64');
    expect(report.ok).toBe(false);
    expect(report.problem).toContain('native-runtime.json');
  });

  it('运行时路径含中文/非 ASCII 时明确提示切到英文路径', () => {
    expect(softvoicePathProblem('D:/CoopanionVoice/runtime')).toBeNull();
    expect(softvoicePathProblem('D:/中文目录/runtime')).toContain('英文路径');
    expect(inspectSoftvoiceRuntime('D:/中文目录/runtime', 'win32').problem).toContain('中文');
  });

  it('上游原始便携包缺少 native-runtime.json 时拒绝，提示用插件下载便携版或完整运行时', () => {
    const root = tempDir('softvoice-portable-');
    writeFileSync(join(root, 'portable-manifest.json'), JSON.stringify({
      version: '0.5.8',
      runtime: { dll: 'native/libqwen.dll', model: 'models/talker.gguf', codec: 'models/codec.gguf', speechOnly: { format: 1 } },
    }));
    const report = inspectSoftvoiceRuntime(root, 'win32');
    expect(report.ok).toBe(false);
    expect(report.full).toBe(false);
    expect(report.speechOnly).toBe(true);
    expect(report.problem).toContain('native-runtime.json');
    expect(report.version).toBe('0.5.8');
  });
});

describe('SoftVoice 音色包', () => {
  it('从 WAV 创建后能读回，key 与上游 canonical manifest 规则一致', () => {
    const data = tempDir('softvoice-pack-');
    const audio = wav({ seconds: 5 });
    const pack = createSoftvoicePack(data, audio, { name: '小雨', text: '今天也辛苦啦。', id: 'xiaoyu' });
    expect(pack.valid).toBe(true);
    expect(pack.key).toMatch(/^xiaoyu-[a-f0-9]{12}$/);
    expect(pack.duration).toBeCloseTo(5, 5);
    expect(existsSync(join(pack.dir, 'reference.wav'))).toBe(true);
    const read = readSoftvoicePack(data, pack.key);
    expect(read.sha256).toBe(sha256(audio));
    expect(read.name).toBe('小雨');
    expect(listSoftvoicePacks(data).map((p) => p.key)).toEqual([pack.key]);
    const manifest = JSON.parse(readFileSync(join(pack.dir, 'voice.json'), 'utf8'));
    expect(softvoicePackKey(manifest)).toBe(pack.key);
  });

  it('导入合法 ZIP 幂等；同 id 不同内容生成新 key，不覆盖', () => {
    const data = tempDir('softvoice-import-');
    const zip = packZip();
    const first = importSoftvoiceZip(data, 'a.zip', zip);
    const again = importSoftvoiceZip(data, 'b.zip', zip);
    expect(again.key).toBe(first.key);
    const otherAudio = wav({ seconds: 4 });
    const second = importSoftvoiceZip(data, 'c.zip', packZip({
      wav: otherAudio,
      manifest: {
        format: 'local-voice-pack', version: 1, id: 'xiaoyu', name: '小雨', language: 'Chinese',
        referenceText: '另一段话。', sha256: sha256(otherAudio),
      },
    }));
    expect(second.key).not.toBe(first.key);
    expect(listSoftvoicePacks(data)).toHaveLength(2);
  });

  it('参考语言按台本自动判断（中/英/日），也支持显式覆盖与 ZIP 保留，其它语言被拒绝', () => {
    const data = tempDir('softvoice-lang-');
    expect(detectSoftvoiceRefLang('こんにちは、元気ですか。')).toBe('Japanese');
    expect(detectSoftvoiceRefLang('Hello there.')).toBe('English');
    expect(detectSoftvoiceRefLang('你好，世界。')).toBe('Chinese');
    expect(detectSoftvoiceRefLang('♪～')).toBe('Chinese');

    const jp = createSoftvoicePack(data, wav(), { name: 'ゆい', text: 'おはようございます。', id: 'yui' });
    expect(jp.language).toBe('Japanese');
    expect(readSoftvoicePack(data, jp.key).language).toBe('Japanese');
    const en = createSoftvoicePack(data, wav(), { name: 'Mia', text: 'Good morning.', id: 'mia' });
    expect(en.language).toBe('English');
    const zh = createSoftvoicePack(data, wav(), { name: '小雨', text: '早上好。', id: 'xiaoyu' });
    expect(zh.language).toBe('Chinese');
    const explicit = createSoftvoicePack(data, wav(), { name: '显式', text: '早上好。', id: 'mixed-meta', language: 'en' });
    expect(explicit.language).toBe('English');
    expect(new Set([jp.key, en.key, zh.key, explicit.key]).size).toBe(4);

    const audio = wav({ seconds: 4 });
    const jpZip = packZip({
      wav: audio,
      manifest: {
        format: 'local-voice-pack', version: 1, id: 'yui', name: 'ゆい', language: 'Japanese',
        referenceText: 'おはようございます。', sha256: sha256(audio),
      },
    });
    expect(importSoftvoiceZip(tempDir('softvoice-lang-zip-'), 'jp.zip', jpZip).language).toBe('Japanese');

    expect(() => createSoftvoicePack(data, audio, { name: 'bad', text: '안녕', id: 'bad-lang', language: 'Korean' }))
      .toThrow(/仅支持中文（Chinese）、英语（English）或日语（Japanese）/);
    const badZip = packZip({
      wav: audio,
      manifest: {
        format: 'local-voice-pack', version: 1, id: 'bad-lang', name: 'bad', language: 'Korean',
        referenceText: '안녕', sha256: sha256(audio),
      },
    });
    expect(() => importSoftvoiceZip(data, 'bad.zip', badZip)).toThrow(/仅支持中文（Chinese）、英语（English）或日语（Japanese）/);
  });

  it('常见 WAV 自动转为 24 kHz 单声道 PCM16（48k 立体声、44.1k 24-bit、float32、16k 8-bit）', () => {
    const data = tempDir('softvoice-convert-');
    const cases: Array<[string, Buffer]> = [
      ['stereo48', makeWav({ rate: 48_000, channels: 2, seconds: 4 })],
      ['mono44k24', makeWav({ rate: 44_100, bits: 24, seconds: 4 })],
      ['float24k', makeWav({ rate: 24_000, bits: 32, format: 3, seconds: 4 })],
      ['mono16k8', makeWav({ rate: 16_000, bits: 8, seconds: 4 })],
    ];
    for (const [id, bytes] of cases) {
      const pack = createSoftvoicePack(data, bytes, { name: id, text: '你好。', id: `conv-${id}` });
      expect(pack.valid, id).toBe(true);
      const out = readFileSync(pack.referencePath);
      expect(out.toString('ascii', 0, 4), id).toBe('RIFF');
      expect(out.readUInt16LE(22), id).toBe(1);
      expect(out.readUInt32LE(24), id).toBe(24_000);
      expect(out.readUInt16LE(34), id).toBe(16);
      expect(Math.abs(pack.duration - 4), id).toBeLessThan(0.05);
      expect(validateSoftvoiceWav(out).peak, id).toBeGreaterThan(100);
    }
    // 440 Hz 音调重采样后频率与时长保持不变（验证没有把 48k 当 24k 播放）。
    const pack = listSoftvoicePacks(data).find((p) => p.id === 'conv-stereo48')!;
    const pcm = readFileSync(pack.referencePath).subarray(44);
    let crossings = 0;
    let prev = pcm.readInt16LE(0);
    for (let i = 2; i < pcm.length; i += 2) {
      const cur = pcm.readInt16LE(i);
      if ((prev < 0) !== (cur < 0)) crossings++;
      prev = cur;
    }
    const freq = crossings / 2 / (pcm.length / 2 / 24_000);
    expect(freq).toBeGreaterThan(430);
    expect(freq).toBeLessThan(450);
  });

  it('随包预设只剩 dfy，旧数据目录里的 female/male/xll 预设副本自动清理', () => {
    const data = tempDir('softvoice-presets-');
    const root = join(data, 'softvoice', 'voices');
    for (const key of ['female-8a3a3d8cf04d', 'male-2a09a33f5afa', 'xll-8b209ac77575', 'user-abc123abc123']) {
      mkdirSync(join(root, key), { recursive: true });
      writeFileSync(join(root, key, 'note.txt'), 'x');
    }
    mkdirSync(join(data, 'softvoice', 'emotions', 'female-8a3a3d8cf04d'), { recursive: true });
    mkdirSync(join(data, 'softvoice', 'emotions', 'xll-8b209ac77575'), { recursive: true });
    const presets = listSoftvoicePresets(data);
    expect(presets.map((p) => p.id)).toEqual(['dfy']);
    expect(presets.every((p) => p.valid && p.language === 'Chinese')).toBe(true);
    expect(existsSync(join(root, 'female-8a3a3d8cf04d'))).toBe(false);
    expect(existsSync(join(root, 'male-2a09a33f5afa'))).toBe(false);
    expect(existsSync(join(root, 'xll-8b209ac77575'))).toBe(false);
    expect(existsSync(join(data, 'softvoice', 'emotions', 'female-8a3a3d8cf04d'))).toBe(false);
    expect(existsSync(join(data, 'softvoice', 'emotions', 'xll-8b209ac77575'))).toBe(false);
    expect(existsSync(join(root, 'user-abc123abc123'))).toBe(true);
  });

  it('非法 WAV（时长、静音、非 WAV、未知编码）仍被拒绝', () => {
    const data = tempDir('softvoice-badwav-');
    const cases: Array<[Buffer, RegExp]> = [
      [wav({ seconds: 16 }), /3–15|800,000/],
      [wav({ seconds: 2 }), /3–15/],
      [wav({ peak: 0 }), /无声/],
      [Buffer.from('not a wav'), /RIFF|WAVE/],
      [makeWav({ seconds: 4, format: 99 }), /PCM 或 IEEE float/],
    ];
    for (const [bytes, pattern] of cases) {
      expect(() => createSoftvoicePack(data, bytes, { name: 'x', text: 'y', id: 'bad-voice' })).toThrow(pattern);
    }
  });

  it('非法 ZIP / manifest 被拒绝且不影响已有音色', () => {
    const data = tempDir('softvoice-badzip-');
    const good = createSoftvoicePack(data, wav(), { name: '好音色', text: '你好。', id: 'good-voice' });
    const audio = wav();
    const manifest = {
      format: 'local-voice-pack', version: 1, id: 'xiaoyu', name: '小雨', language: 'Chinese',
      referenceText: '今天也辛苦啦。', sha256: sha256(audio),
    };
    const bad: Array<[string, Buffer]> = [
      ['sha mismatch', packZip({ wav: audio, manifest: { ...manifest, sha256: '0'.repeat(64) } })],
      ['missing transcript', packZip({ wav: audio, manifest: { ...manifest, referenceText: '' } })],
      ['extra file', packZip({ wav: audio, manifest, extra: [{ name: 'evil.txt', data: Buffer.from('x') }] })],
      ['path traversal', makeZip([
        { name: '../voice.json', data: Buffer.from(JSON.stringify(manifest)) },
        { name: 'reference.wav', data: audio },
      ])],
      ['encrypted', makeZip([
        { name: 'voice.json', data: Buffer.from(JSON.stringify(manifest)), flags: 1 },
        { name: 'reference.wav', data: audio, flags: 1 },
      ])],
      ['symlink', makeZip([
        { name: 'voice.json', data: Buffer.from(JSON.stringify(manifest)) },
        { name: 'reference.wav', data: audio, externalAttr: (0o120777 << 16) >>> 0 },
      ])],
      ['unknown method', makeZip([
        { name: 'voice.json', data: Buffer.from(JSON.stringify(manifest)), method: 99 },
        { name: 'reference.wav', data: audio },
      ])],
      ['duplicate names', makeZip([
        { name: 'voice.json', data: Buffer.from(JSON.stringify(manifest)) },
        { name: 'voice.json', data: Buffer.from(JSON.stringify(manifest)) },
        { name: 'reference.wav', data: audio },
      ])],
      ['too large', Buffer.alloc(2 * 1024 * 1024 + 1)],
    ];
    for (const [label, zip] of bad) {
      expect(() => importSoftvoiceZip(data, 'bad.zip', zip), label).toThrow();
    }
    expect(listSoftvoicePacks(data).map((p) => p.key)).toEqual([good.key]);
  });

  it('可删除非激活包，拒绝删除当前激活包；坏包在列表中标记 invalid', () => {
    const data = tempDir('softvoice-remove-');
    const pack = createSoftvoicePack(data, wav(), { name: '小雨', text: '你好。', id: 'xiaoyu' });
    expect(() => removeSoftvoicePack(data, pack.key, pack.key)).toThrow(/不能删除|激活/);
    expect(removeSoftvoicePack(data, pack.key, '')).toBe(true);
    expect(() => readSoftvoicePack(data, pack.key)).toThrow();
    const broken = createSoftvoicePack(data, wav(), { name: '坏', text: '你好。', id: 'broken-voice' });
    writeFileSync(join(broken.dir, 'voice.json'), JSON.stringify({ bad: true }));
    const listed = listSoftvoicePacks(data).find((p) => p.key === broken.key);
    expect(listed?.valid).toBe(false);
    expect(listed?.problem).toBeTruthy();
  });
});

describe('SoftVoice 分句与裸 PCM', () => {
  it('按 Unicode 码点切成 ≤60 字且不改写原文', () => {
    const long = '你好，世界。'.repeat(30);
    const pieces = splitSoftvoiceText(long);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((p) => [...p].length <= 60)).toBe(true);
    expect(pieces.join('')).toBe(long);
  });

  it('长句按上限 32 字硬切，英文优先在空格处切', () => {
    const hard = '字'.repeat(130);
    expect(splitSoftvoiceText(hard).map((p) => [...p].length)).toEqual([32, 32, 32, 32, 2]);
    const english = 'hello world '.repeat(20);
    const parts = splitSoftvoiceText(english);
    expect(parts.every((p) => [...p].length <= 32)).toBe(true);
    expect(parts.join('')).toBe(english);
    expect(parts[0]!.endsWith(' ')).toBe(true);
  });

  it('长句优先在自然标点、靠近 24 字处切开；短句不拆', () => {
    const long = `${'甲'.repeat(24)}，${'乙'.repeat(20)}`;
    const pieces = splitSoftvoiceText(long);
    expect(pieces.map((p) => [...p].length)).toEqual([25, 20]);
    expect(pieces[0]!.endsWith('，')).toBe(true);
    expect(splitSoftvoiceText('你好，世界。')).toEqual(['你好，世界。']);
    // 33 字整句（32 字 + 句号）不能把句号单独切成一片，也不应把单词拆开重发。
    const withStop = `${'甲'.repeat(32)}。`;
    const split = splitSoftvoiceText(withStop);
    expect(split).toEqual([withStop]);
    const longerStop = `${'甲'.repeat(64)}。`;
    const longerParts = splitSoftvoiceText(longerStop);
    expect(longerParts.map((p) => [...p].length)).toEqual([32, 33]);
    expect(longerParts.join('')).toBe(longerStop);
    expect(longerParts.every((p) => [...p].some((ch) => /[\p{L}\p{N}]/u.test(ch)))).toBe(true);
  });

  it('连续句末标点与收尾引号并入前句；纯标点不产出片段；尾部标点封顶 60 字', () => {
    const burst = `${'甲'.repeat(32)}！？`;
    expect(splitSoftvoiceText(burst)).toEqual([burst]);
    const quoted = `「${'甲'.repeat(29)}。」」`;
    expect(splitSoftvoiceText(quoted)).toEqual([quoted]);
    expect(splitSoftvoiceText('。。')).toEqual([]);
    expect(splitSoftvoiceText('！？')).toEqual([]);
    const longTail = `${'甲'.repeat(32)}${'，'.repeat(100)}`;
    const parts = splitSoftvoiceText(longTail);
    expect(parts).toHaveLength(1);
    expect([...parts[0]!].length).toBe(60);
    expect(parts[0]!.startsWith('甲'.repeat(32))).toBe(true);
    for (const bad of [burst, quoted, longTail]) {
      for (const piece of splitSoftvoiceText(bad)) {
        expect([...piece].length).toBeLessThanOrEqual(60);
        expect(/[\p{L}\p{N}]/u.test(piece)).toBe(true);
      }
    }
  });

  it('emoji 等代理对按码点计数', () => {
    const text = '😀'.repeat(61);
    const pieces = splitSoftvoiceText(text);
    expect(pieces.map((p) => [...p].length)).toEqual([32, 29]);
  });

  it('空格分词语言按 60/40 词边界分段且不拆单词；中文/日文保持 32/24', () => {
    const text = 'hello world '.repeat(20).trim();
    const pieces = splitSoftvoiceText(text, 'en');
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((p) => p.length <= 60 && p.length > 0)).toBe(true);
    expect(pieces.every((p) => p.split(' ').every((w) => w === 'hello' || w === 'world'))).toBe(true);
    expect(pieces.join(' ')).toBe(text);
    const de = 'Donaudampfschifffahrtsgesellschaft '.repeat(5).trim();
    for (const piece of splitSoftvoiceText(de, 'de')) {
      expect(piece.length).toBeLessThanOrEqual(60);
      expect(piece.split(' ').every((w) => w === 'Donaudampfschifffahrtsgesellschaft')).toBe(true);
    }
    const ja = `${'あ'.repeat(32)}${'い'.repeat(20)}`;
    expect(splitSoftvoiceText(ja, 'ja')).toEqual(splitSoftvoiceText(ja));
    expect(splitSoftvoiceText(ja, 'ja').map((p) => [...p].length)).toEqual([32, 20]);
    expect(splitSoftvoiceText('こんにちは。', 'ja')).toEqual(['こんにちは。']);
  });

  it('空格分词语言硬切时不切断 emoji 代理对，按码点 ≤60', () => {
    const text = `${'a'.repeat(59)}😀${'b'.repeat(5)}`;
    const pieces = splitSoftvoiceText(text, 'de');
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.join('')).toBe(text);
    expect(pieces.every((p) => [...p].length <= 60)).toBe(true);
    expect(pieces.every((p) => !/[\uD800-\uDFFF]/.test(p.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')))).toBe(true);
  });

  it('rawPcmChunks 处理跨块的奇数字节', async () => {
    const input = Buffer.from([1, 2, 3, 4, 5, 6, 7]);
    const body = (async function* () {
      yield input.subarray(0, 1);
      yield input.subarray(1, 3);
      yield input.subarray(3, 6);
      yield input.subarray(6);
    })();
    const chunks = [];
    for await (const c of rawPcmChunks(body, 24_000)) chunks.push(c);
    expect(chunks.every((c) => c.sampleRate === 24_000 && c.pcm.length % 2 === 0)).toBe(true);
    expect(Buffer.concat(chunks.map((c) => c.pcm))).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
  });
});

describe('SoftVoice 语言（10 种语言与 auto 规则）', () => {
  it('显式 10 种语言原样透传（尊重混合文本的显式覆盖）', () => {
    for (const lang of ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'it', 'ru', 'pt'] as const) {
      expect(softvoiceLangFor('你好', lang)).toBe(lang);
    }
    expect(softvoiceLangFor('你好', 'en')).toBe('en');
    expect(softvoiceLangFor('こんにちは世界', 'zh')).toBe('zh');
    expect(softvoiceLangFor('hello', 'ja')).toBe('ja');
  });

  it('auto 保留假名/汉字/拉丁规则，韩文改为 ko，判断不了按中文', () => {
    expect(softvoiceLangFor('こんにちは', 'auto')).toBe('ja');
    expect(softvoiceLangFor('今日はいい天気', 'auto')).toBe('ja');
    expect(softvoiceLangFor('你好', 'auto')).toBe('zh');
    expect(softvoiceLangFor('hello world', 'auto')).toBe('en');
    expect(softvoiceLangFor('12345', 'auto')).toBe('zh');
    expect(softvoiceLangFor('안녕하세요', 'auto')).toBe('ko');
  });

  it('yue 等不支持的显式语言明确拒绝，提示支持的语言列表', () => {
    expect(() => softvoiceLangFor('你好', 'yue')).toThrow(SoftvoiceUnsupportedLanguage);
    expect(() => softvoiceLangFor('你好', 'yue')).toThrow(/当前支持中文、英语、日语、韩语/);
    expect(() => softvoiceLangFor('你好', 'yue')).toThrow(/不支持 粤语/);
  });
});

describe('SoftVoice worker 参数与指纹', () => {
  it('解析 worker --list-devices 输出（取最后一行 JSON）', () => {
    const out = [
      'some log line',
      JSON.stringify({ devices: [
        { index: 0, name: 'AMD Radeon(TM) Graphics', kind: 'integrated', vendorId: 4098 },
        { index: 1, name: 'NVIDIA GeForce RTX 4060', kind: 'discrete', vendorId: 4318 },
      ] }),
    ].join('\n');
    expect(parseSoftvoiceDeviceList(out)).toEqual([
      { index: 0, name: 'AMD Radeon(TM) Graphics', kind: 'integrated', vendorId: 4098 },
      { index: 1, name: 'NVIDIA GeForce RTX 4060', kind: 'discrete', vendorId: 4318 },
    ]);
    expect(parseSoftvoiceDeviceList('no json')).toEqual([]);
    expect(parseSoftvoiceDeviceList('{"devices":[{"index":"bad","name":""}]}')).toEqual([]);
  });

  it('按契约生成参数，可选 device 与 verify-cache', () => {
    const args = softvoiceWorkerArgs({
      dir: 'D:/rt', voiceKey: 'builtin', voicePackDir: 'D:/pack', refPadFrames: 0, flashAttention: false,
      cache: false, gateMode: 'stable', headTrimMs: 12, device: 'RTX 4060', verifyCacheDir: 'D:/data/softvoice/verify-cache',
    }, 12345, 'tok', 'worker.py');
    expect(args).toContain('-I');
    expect(args).toContain('--runtime');
    expect(args[args.indexOf('--runtime') + 1]).toBe('D:/rt');
    expect(args[args.indexOf('--voice-pack') + 1]).toBe('D:/pack');
    expect(args[args.indexOf('--port') + 1]).toBe('12345');
    expect(args[args.indexOf('--token') + 1]).toBe('tok');
    expect(args[args.indexOf('--ref-pad-frames') + 1]).toBe('0');
    expect(args[args.indexOf('--flash-attention') + 1]).toBe('0');
    expect(args[args.indexOf('--cache') + 1]).toBe('0');
    expect(args[args.indexOf('--gate') + 1]).toBe('stable');
    expect(args[args.indexOf('--head-trim-ms') + 1]).toBe('12');
    expect(args[args.indexOf('--verify-cache') + 1]).toBe('D:/data/softvoice/verify-cache');
    expect(args[args.indexOf('--device') + 1]).toBe('RTX 4060');
  });

  it('目录、音色或低延迟参数变化都会改变指纹', () => {
    const base = { dir: 'D:/rt', voiceKey: 'builtin', refPadFrames: 8, flashAttention: true, cache: true, gateMode: 'fast' as const, headTrimMs: 8 };
    const fp = softvoiceSpecFingerprint(base);
    expect(softvoiceSpecFingerprint({ ...base })).toBe(fp);
    expect(softvoiceSpecFingerprint({ ...base, voiceKey: 'x' })).not.toBe(fp);
    expect(softvoiceSpecFingerprint({ ...base, dir: 'D:/rt2' })).not.toBe(fp);
    expect(softvoiceSpecFingerprint({ ...base, refPadFrames: 0 })).not.toBe(fp);
    expect(softvoiceSpecFingerprint({ ...base, flashAttention: false })).not.toBe(fp);
    expect(softvoiceSpecFingerprint({ ...base, cache: false })).not.toBe(fp);
    expect(softvoiceSpecFingerprint({ ...base, gateMode: 'stable' })).not.toBe(fp);
    expect(softvoiceSpecFingerprint({ ...base, headTrimMs: 0 })).not.toBe(fp);
    expect(softvoiceSpecFingerprint({ ...base, emotionsDigest: 'a' })).not.toBe(fp);
    expect(softvoiceSpecFingerprint({ ...base, emotionsManifest: 'D:/rt/manifest.json' })).not.toBe(fp);
  });

  it('只有音色/情绪参考变化可热切换；引擎参数变化仍需重载', () => {
    const base = { dir: 'D:/rt', voiceKey: 'builtin', refPadFrames: 8, flashAttention: true, cache: true, gateMode: 'fast' as const, headTrimMs: 8 };
    expect(softvoiceCanHotSwitch(base, { ...base })).toBe(true);
    expect(softvoiceCanHotSwitch(base, { ...base, voiceKey: 'x' })).toBe(true);
    expect(softvoiceCanHotSwitch(base, { ...base, voiceKey: 'x-abc123abc123', voicePackDir: 'D:/packs/x-abc123abc123' })).toBe(true);
    expect(softvoiceCanHotSwitch(base, { ...base, emotionsManifest: 'D:/rt/manifest.json', emotionsDigest: 'abc' })).toBe(true);
    expect(softvoiceCanHotSwitch(base, { ...base, dir: 'D:/rt2' })).toBe(false);
    expect(softvoiceCanHotSwitch(base, { ...base, refPadFrames: 0 })).toBe(false);
    expect(softvoiceCanHotSwitch(base, { ...base, flashAttention: false })).toBe(false);
    expect(softvoiceCanHotSwitch(base, { ...base, cache: false })).toBe(false);
    expect(softvoiceCanHotSwitch(base, { ...base, gateMode: 'stable' })).toBe(false);
    expect(softvoiceCanHotSwitch(base, { ...base, headTrimMs: 0 })).toBe(false);
    expect(softvoiceCanHotSwitch(base, { ...base, device: 'RTX 4060' })).toBe(false);
  });
});

const FAKE_WORKER = `
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
const port = Number(arg('--port'));
const token = arg('--token');
const cfg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fake-config.json'), 'utf8'));
let speechCalls = 0;
let busyFirst = Number(cfg.busyFirst || 0);
let active = 0;
let maxActive = 0;
let voiceKey = cfg.voiceKey || 'builtin';
const inputs = [];
const switches = [];
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(JSON.stringify({ error: 'bad token' })); return; }
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ready: true, phase: 'ready', voice: { key: voiceKey, name: voiceKey === 'builtin' ? 'builtin' : voiceKey, frames: 55 }, sampleRate: 24000, backend: 'vulkan' }));
    return;
  }
  if (req.url === '/stats') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ speechCalls, active, maxActive, inputs, switches }));
    return;
  }
  if (req.url === '/v1/voice/switch' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      switches.push(body);
      if (cfg.switchError || String(body.voicePackDir || '').includes('bad')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: cfg.switchError || 'bad voice pack' }));
        return;
      }
      voiceKey = body.voiceKey || (body.voicePackDir ? String(body.voicePackDir).split(/[\\/]/).filter(Boolean).pop() : 'builtin') || 'builtin';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, voice: { key: voiceKey, name: voiceKey === 'builtin' ? 'soft-child-design-2' : voiceKey, frames: 55 } }));
    });
    return;
  }
  if (req.url === '/v1/audio/speech' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      speechCalls++;
      inputs.push(body);
      if (cfg.status && Number(cfg.status) !== 200) {
        res.writeHead(Number(cfg.status), { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: cfg.error || 'bad' }));
        return;
      }
      if (busyFirst > 0) {
        busyFirst--;
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ error: 'busy', retryAfterMs: 5 }));
        return;
      }
      active++;
      maxActive = Math.max(maxActive, active);
      if (cfg.slowMs) await new Promise((r) => setTimeout(r, Number(cfg.slowMs)));
      res.writeHead(200, { 'content-type': 'audio/pcm', 'x-softvoice-sample-rate': '24000', 'x-softvoice-voice': voiceKey, 'x-softvoice-cache': cfg.cache === 'hit' ? 'hit' : 'miss', 'cache-control': 'no-store' });
      const pcm = Buffer.from(cfg.pcmHex || '0100020003000400', 'hex');
      if (cfg.odd) {
        for (let i = 0; i < pcm.length; i += 3) res.write(pcm.subarray(i, i + 3));
        res.end();
      } else {
        res.end(pcm);
      }
      active--;
    });
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, '127.0.0.1');
`;

function fakeWorkerDir(cfg: Record<string, unknown>): { script: string; dir: string } {
  const dir = tempDir('softvoice-fake-');
  const script = join(dir, 'fake-worker.mjs');
  writeFileSync(script, FAKE_WORKER);
  writeFileSync(join(dir, 'fake-config.json'), JSON.stringify(cfg));
  return { script, dir };
}

function launchFrom(workerScript: string, onToken?: (token: string, url: string) => void): (file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess {
  return (_file, args, opts) => {
    const at = (name: string): string => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? '' : ''; };
    const port = at('--port');
    const token = at('--token');
    onToken?.(token, `http://127.0.0.1:${port}`);
    return spawn(process.execPath, [workerScript, '--port', port, '--token', token], {
      cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
  };
}

const log = { warn: () => {}, info: () => {} } as never;

describe('SoftvoiceServer（伪 worker）', () => {
  it('启动、健康检查、裸 PCM 流与串行队列', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({ pcmHex: '0100020003000400', odd: true, slowMs: 20 });
    let token = '';
    let base = '';
    const server = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake.script, (t, u) => { token = t; base = u; }),
      pollMs: 10,
      readyTimeoutMs: 3000,
    });
    await server.start({ dir: runtime, workerEntry: fake.script });
    expect(server.state().phase).toBe('ready');
    expect(server.state().url).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(server.snapshot().voiceKey).toBe('builtin');

    const [a, b] = await Promise.all([
      collect(server.synthesize('第一句。', 'zh')),
      collect(server.synthesize('第二句。', 'zh')),
    ]);
    expect(a.pcm.length).toBeGreaterThan(0);
    expect(b.pcm.length).toBeGreaterThan(0);
    expect(a.pcm.length % 2).toBe(0);
    const stats = await (await fetch(`${base}/stats`, { headers: { authorization: `Bearer ${token}` } })).json() as { speechCalls: number; maxActive: number; inputs: Array<{ input: string }> };
    expect(stats.speechCalls).toBe(2);
    expect(stats.maxActive).toBe(1);
    expect(stats.inputs.map((i) => i.input).sort()).toEqual(['第一句。', '第二句。']);
    await server.stop();
    expect(server.state().phase).toBe('stopped');
  });

  it('响应头 X-Softvoice-Cache: hit 时每个块带 cacheHit 标记', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({ pcmHex: '0100020003000400', cache: 'hit' });
    const server = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake.script), pollMs: 10, readyTimeoutMs: 3000,
    });
    await server.start({ dir: runtime, workerEntry: fake.script });
    const chunks = [];
    for await (const c of server.synthesize('你好。', 'zh')) chunks.push(c);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.cacheHit === true)).toBe(true);
    await server.stop();
  });

  it('synthesize 的 emotion 会原样带入请求体，分片沿用同一情绪', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({ pcmHex: '0100020003000400' });
    let token = '';
    let base = '';
    const server = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake.script, (t, u) => { token = t; base = u; }),
      pollMs: 10,
      readyTimeoutMs: 3000,
    });
    await server.start({ dir: runtime, workerEntry: fake.script, emotionsManifest: join(runtime, 'manifest.json') });
    await collect(server.synthesize('你好，今天真开心，我们出去玩吧。', 'zh', undefined, 'em-abc'));
    const stats = await (await fetch(`${base}/stats`, { headers: { authorization: `Bearer ${token}` } })).json() as { inputs: Array<{ input: string; emotion?: string }> };
    expect(stats.inputs.length).toBeGreaterThan(0);
    expect(stats.inputs.every((i) => i.emotion === 'em-abc')).toBe(true);
    await server.stop();
  });

  it('switchVoice 热切换参考不重启进程；失败保留原音色', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({ pcmHex: '01000200' });
    let token = '';
    let base = '';
    const server = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake.script, (t, u) => { token = t; base = u; }),
      pollMs: 10,
      readyTimeoutMs: 3000,
    });
    await server.start({ dir: runtime, workerEntry: fake.script });
    const pid = server.state().pid;
    const packDir = 'C:/data/softvoice/voices/xiaoyu-abc123abc123';
    await server.switchVoice({ voiceKey: 'xiaoyu-abc123abc123', voicePackDir: packDir, emotionsManifest: 'C:/data/softvoice/emotions/xiaoyu-abc123abc123/manifest.json' });
    expect(server.state().phase).toBe('ready');
    expect(server.state().pid).toBe(pid);
    expect(server.state().voiceKey).toBe('xiaoyu-abc123abc123');
    expect(server.healthState()?.voice?.key).toBe('xiaoyu-abc123abc123');
    const stats = await (await fetch(`${base}/stats`, { headers: { authorization: `Bearer ${token}` } })).json() as {
      switches: Array<Record<string, string>>;
    };
    expect(stats.switches).toHaveLength(1);
    expect(stats.switches[0]).toMatchObject({
      voiceKey: 'xiaoyu-abc123abc123',
      voicePackDir: packDir,
      emotionsManifest: 'C:/data/softvoice/emotions/xiaoyu-abc123abc123/manifest.json',
    });

    await expect(server.switchVoice({ voiceKey: 'bad', voicePackDir: 'D:/bad' })).rejects.toThrow(/bad voice pack/);
    expect(server.state().voiceKey).toBe('xiaoyu-abc123abc123');
    expect(server.state().pid).toBe(pid);

    await server.switchVoice({ voiceKey: 'builtin', voicePackDir: '', emotionsManifest: '' });
    expect(server.state().voiceKey).toBe('builtin');
    expect(server.state().pid).toBe(pid);
    await server.stop();
  });

  it('长句分片后每段都 ≤60 字发给 worker', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({ pcmHex: '01000200' });
    let token = '';
    let base = '';
    const server = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake.script, (t, u) => { token = t; base = u; }),
      pollMs: 10,
      readyTimeoutMs: 3000,
    });
    await server.start({ dir: runtime, workerEntry: fake.script });
    const result = await collect(server.synthesize('你好，'.repeat(40), 'zh'));
    expect(result.pcm.length).toBeGreaterThan(0);
    const stats = await (await fetch(`${base}/stats`, { headers: { authorization: `Bearer ${token}` } })).json() as { inputs: Array<{ input: string }> };
    expect(stats.inputs.length).toBeGreaterThan(1);
    expect(stats.inputs.every((i) => [...i.input].length <= 60)).toBe(true);
    await server.stop();
  });

  it('auto 混排分片后逐段发送对应语言标记（ja/zh）', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({ pcmHex: '01000200' });
    let token = '';
    let base = '';
    const server = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake.script, (t, u) => { token = t; base = u; }),
      pollMs: 10,
      readyTimeoutMs: 3000,
    });
    await server.start({ dir: runtime, workerEntry: fake.script });
    // 32 个假名 + 32 个汉字：无标点长句被切成两片，auto 分别判为 ja 与 zh。
    const text = `${'あ'.repeat(32)}${'你'.repeat(32)}`;
    const result = await collect(server.synthesize(text, 'auto'));
    expect(result.pcm.length).toBeGreaterThan(0);
    const stats = await (await fetch(`${base}/stats`, { headers: { authorization: `Bearer ${token}` } })).json() as { inputs: Array<{ input: string; language: string }> };
    expect(stats.inputs.map((i) => i.language)).toEqual(['ja', 'zh']);
    expect(stats.inputs.map((i) => [...i.input].length)).toEqual([32, 32]);
    await server.stop();
  });

  it('显式空格语言按 60/40 词边界分片发送对应语言标记（de）', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({ pcmHex: '01000200' });
    let token = '';
    let base = '';
    const server = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake.script, (t, u) => { token = t; base = u; }),
      pollMs: 10,
      readyTimeoutMs: 3000,
    });
    await server.start({ dir: runtime, workerEntry: fake.script });
    const text = 'Guten Morgen, wie geht es dir heute? '.repeat(6).trim();
    const result = await collect(server.synthesize(text, 'de'));
    expect(result.pcm.length).toBeGreaterThan(0);
    const stats = await (await fetch(`${base}/stats`, { headers: { authorization: `Bearer ${token}` } })).json() as { inputs: Array<{ input: string; language: string }> };
    expect(stats.inputs.length).toBeGreaterThan(1);
    expect(stats.inputs.every((i) => i.language === 'de')).toBe(true);
    expect(stats.inputs.every((i) => i.input.length <= 60)).toBe(true);
    expect(stats.inputs.map((i) => i.input).join(' ')).toBe(text);
    await server.stop();
  });

  it('429 自动重试并标记 retried；400 不重试并抛确定性错误', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({ pcmHex: '01000200', busyFirst: 2 });
    const server = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake.script), pollMs: 10, readyTimeoutMs: 3000,
    });
    await server.start({ dir: runtime, workerEntry: fake.script });
    const chunks = [];
    for await (const c of server.synthesize('你好。', 'zh')) chunks.push(c);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]!.retried).toBe(true);
    await server.stop();

    const fake400 = fakeWorkerDir({ status: 400, error: 'unsupported language' });
    const server400 = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake400.script), pollMs: 10, readyTimeoutMs: 3000,
    });
    await server400.start({ dir: runtime, workerEntry: fake400.script });
    let error: unknown;
    try {
      for await (const _ of server400.synthesize('你好。', 'zh')) { /* 不应产出 */ }
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('unsupported language');
    await server400.stop();
  });

  it('请求取消时中止当前 HTTP 请求', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({ pcmHex: '01000200', slowMs: 500 });
    const server = new SoftvoiceServer(log, () => {}, {
      launch: launchFrom(fake.script), pollMs: 10, readyTimeoutMs: 3000,
    });
    await server.start({ dir: runtime, workerEntry: fake.script });
    const ctrl = new AbortController();
    const p = collect(server.synthesize('你好。', 'zh', ctrl.signal));
    setTimeout(() => ctrl.abort(), 30);
    await expect(p).rejects.toThrow();
    await server.stop();
  });

  it('启动失败/健康不返回时进入 error 并带 stderr 尾', async () => {
    const runtime = runtimeDir();
    const fake = fakeWorkerDir({});
    const server = new SoftvoiceServer(log, () => {}, {
      launch: () => spawn(process.execPath, ['-e', 'console.error("boom-stderr"); process.exit(3)'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }),
      pollMs: 10, readyTimeoutMs: 500,
    });
    await server.start({ dir: runtime, workerEntry: fake.script });
    expect(server.state().phase).toBe('error');
    expect(server.state().detail ?? '').toContain('boom-stderr');
  });

  it('无效运行时目录启动失败', async () => {
    const server = new SoftvoiceServer(log, () => {}, { pollMs: 10, readyTimeoutMs: 500 });
    await server.start({ dir: runtimeDir({ missingModel: true }) });
    expect(server.state().phase).toBe('error');
    expect(server.state().detail ?? '').toContain('缺文件');
  });
});

async function collect(gen: AsyncGenerator<{ sampleRate: number; pcm: Buffer }>): Promise<{ pcm: Buffer; chunks: number }> {
  const chunks: Buffer[] = [];
  let count = 0;
  for await (const c of gen) { chunks.push(c.pcm); count++; }
  return { pcm: Buffer.concat(chunks), chunks: count };
}

describe('SoftVoice 托管下载配置', () => {
  it('完整运行时配置去掉 speechOnly，切到托管目录绝对路径并补齐 DLL 目录', () => {
    const root = join(tempDir('softvoice-config-'), 'softvoice', '0.5.8');
    const config = softvoiceFullRuntimeConfig(root, {
      dll: 'native/libqwen.dll',
      model: 'models/model-speech-only-Q8.gguf',
      codec: 'models/codec-speech-only-Q8.gguf',
      dllSha256: 'abc',
      speechOnly: { format: 1 },
      deviceName: 'old-gpu',
      deviceIndex: 2,
      kvContext: 1024,
    });
    expect(config).not.toHaveProperty('speechOnly');
    expect(config).not.toHaveProperty('deviceName');
    expect(config).not.toHaveProperty('deviceIndex');
    expect(config.dll).toBe(join(root, 'native', 'libqwen.dll'));
    expect(config.model).toBe(join(root, 'models', 'model-speech-only-Q8.gguf'));
    expect(config.codec).toBe(join(root, 'models', 'codec-speech-only-Q8.gguf'));
    expect(config.dllDirectories).toEqual([join(root, 'native')]);
    expect(config.dllSha256).toBe('abc');
  });

  it('下载清单首选完整整包，便携版与旧流程单独计量，路径越界会被拒绝', () => {
    expect(SOFTVOICE_DOWNLOAD_BYTES).toBe(SOFTVOICE_COMPLETE_RUNTIME.bytes);
    expect(SOFTVOICE_PORTABLE_DOWNLOAD_BYTES).toBe(1_169_757_822);
    expect(SOFTVOICE_LEGACY_DOWNLOAD_BYTES).toBe(1_169_757_822 + 992_615_488 + 291_150_624);
    const job = new SoftvoiceJob(() => tempDir('softvoice-job-'));
    expect(job.dir()).toMatch(/softvoice[\\/]0\.5\.8$/);
    expect(job.bytes()).toBe(SOFTVOICE_DOWNLOAD_BYTES);
    const portable = new SoftvoiceJob(() => tempDir('softvoice-job-'), async () => {}, 'portable');
    expect(portable.dir()).toMatch(/softvoice[\\/]0\.5\.8-portable$/);
    expect(portable.bytes()).toBe(SOFTVOICE_PORTABLE_DOWNLOAD_BYTES);
    expect(() => softvoiceFullRuntimeConfig('D:/runtime', { dll: '../evil.dll' })).toThrow(/越界/);
  });

  it('macOS 托管安装：清单已发布（字节数/SHA256/来源），便携版与 Linux 明确拒绝', async () => {
    expect(SOFTVOICE_MAC_RUNTIME.path).toBe('softvoice-0.5.8-mac-arm64.tar.gz');
    expect(SOFTVOICE_MAC_RUNTIME.bytes).toBe(1_254_148_512);
    expect(SOFTVOICE_MAC_RUNTIME.sha256).toBe('c516e51b242980e30c92070a6a46e09c622e1ef6e9e734a33e15f17a7301adfd');
    expect(SOFTVOICE_MAC_RUNTIME.sources[0]).toContain('modelscope.cn/models/wocwang/softvoice-for-coopanion');
    expect(SOFTVOICE_MAC_RUNTIME.sources.some((s) => s.includes('/releases/download/softvoice-mac-v0.5.8/'))).toBe(true);
    expect(softvoiceMacRuntimePublished()).toBe(true);
    const full = new SoftvoiceJob(() => tempDir('softvoice-mac-job-'), async () => {}, 'full', 'darwin');
    expect(full.dir()).toMatch(/softvoice[\\/]0\.5\.8$/);
    expect(full.bytes()).toBe(SOFTVOICE_MAC_RUNTIME.bytes);
    const portable = new SoftvoiceJob(() => tempDir('softvoice-mac-job-'), async () => {}, 'portable', 'darwin');
    await portable.install();
    expect(portable.status().phase).toBe('error');
    expect(portable.status().detail).toContain('便携版');
    const linux = new SoftvoiceJob(() => tempDir('softvoice-linux-job-'), async () => {}, 'full', 'linux');
    await linux.install();
    expect(linux.status().phase).toBe('error');
  });

  it('macOS 运行时清单与 GitHub Actions 工作流一致', () => {
    const yml = readFileSync(new URL('../.github/workflows/build-softvoice-mac.yml', import.meta.url), 'utf8');
    expect(yml).toContain('macos-15');
    expect(yml).toContain('buildmetal.sh');
    expect(yml).toContain('libqwen.dylib');
    expect(yml).toContain('softvoice-mac-v');
    expect(yml).toContain('softvoice-${SOFTVOICE_VERSION}-mac-arm64.tar.gz');
  });

  it('便携配置保留 speechOnly，完整配置去掉 speechOnly', () => {
    const root = 'D:/rt';
    const runtime = {
      dll: 'native/libqwen.dll', model: 'models/model-speech-only-Q8.gguf', codec: 'models/codec-speech-only-Q8.gguf',
      speechOnly: { format: 1, hashes: { model: 'a', codec: 'b' } },
    };
    const portable = softvoicePortableRuntimeConfig(root, runtime);
    expect(portable.speechOnly).toEqual({ format: 1, hashes: { model: 'a', codec: 'b' } });
    expect(portable.dll).toBe('D:\\rt\\native\\libqwen.dll');
    expect(softvoiceFullRuntimeConfig(root, runtime)).not.toHaveProperty('speechOnly');
  });
});
