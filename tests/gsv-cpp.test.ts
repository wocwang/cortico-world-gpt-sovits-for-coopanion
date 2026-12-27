import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureJtalkDict, gsvFailureHint, gsvTtsBody, GsvCppServer, inspectGsvDir, jtalkDictDir, normalizeGsvDevice, parseGsvDevices, pickFlag, resolveGsvActualDevice } from '../src/gsv-cpp.ts';
import type { SynthRequest } from '../src/synth.ts';

const dir = mkdtempSync(join(tmpdir(), 'sovits-gsv-'));
const exe = process.platform === 'win32' ? 'gsv_server.exe' : 'gsv_server';
const python = process.platform === 'win32' ? 'python.exe' : 'python3';

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('gsv.cpp 设备解析', () => {
  it('解析 --list-devices 的 GPU 行，忽略 CPU 行', () => {
    const out = [
      'ggml devices (3):',
      '#0 GPU Vulkan0 NVIDIA GeForce RTX 2070 (7.2/7.9 GiB free)',
      '#1 GPU Vulkan1 AMD Radeon(TM) Graphics (10.0/16.0 GiB free)',
      '-- CPU CPU Intel(R) Xeon(R) CPU @ 1.80GHz',
    ].join('\n');
    expect(parseGsvDevices(out)).toEqual([
      { index: 0, name: 'NVIDIA GeForce RTX 2070' },
      { index: 1, name: 'AMD Radeon(TM) Graphics' },
    ]);
  });

  it('设备值归一：cpu / vulkan / vulkan:N', () => {
    expect(normalizeGsvDevice('cpu')).toBe('cpu');
    expect(normalizeGsvDevice('VULKAN')).toBe('vulkan');
    expect(normalizeGsvDevice('1')).toBe('vulkan:1');
    expect(normalizeGsvDevice('vulkan:2')).toBe('vulkan:2');
    expect(normalizeGsvDevice('bad')).toBe('vulkan');
    expect(normalizeGsvDevice(undefined)).toBe('vulkan');
  });

  it('实际设备解析：自动（vulkan）→ 第一个 GPU；指定索引/cpu 原样；外部或未启动为空', () => {
    const devices = [{ index: 0, name: 'RTX 5070 Ti' }, { index: 1, name: 'iGPU' }];
    expect(resolveGsvActualDevice('vulkan', devices)).toBe('vulkan:0');
    expect(resolveGsvActualDevice('vulkan', [])).toBe('vulkan');
    expect(resolveGsvActualDevice('vulkan:1', devices)).toBe('vulkan:1');
    expect(resolveGsvActualDevice('cpu', devices)).toBe('cpu');
    expect(resolveGsvActualDevice(undefined, devices)).toBeNull();
    expect(resolveGsvActualDevice('vulkan', devices, true)).toBeNull();
  });
});

function file(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'x');
}

/** 一键包目录：gsv_server + models/*.gguf + Python + 文本前端。 */
function modelsAt(modelsDir: string): void {
  for (const name of [
    'gsv-ar-q8.gguf',
    'gsv-cond-f16.gguf',
    'gsv-dit-f16all.gguf',
    'gsv-hubert-f16.gguf',
    'gsv-refcode.gguf',
    'gsv-vocoder-f32.gguf',
    'gsv-bert-f16.gguf',
  ]) file(join(modelsDir, name));
}

function packageAt(root: string): void {
  file(join(root, 'bin', exe));
  modelsAt(join(root, 'models'));
  file(join(root, 'python', python));
  file(join(root, 'tools', 'text_sidecar.py'));
}

const request: SynthRequest = {
  text: '你好，欢迎使用语音合成系统。',
  refAudio: 'D:\\voices\\ref.wav',
  refText: '参考音频的台本',
  speed: 1,
  seed: 20261014,
  textLang: 'zh',
  promptLang: 'zh',
};

describe('gsv.cpp 目录探测', () => {
  it('标准一键包布局可用', () => {
    const root = join(dir, 'ok');
    packageAt(root);
    const report = inspectGsvDir(root);
    expect(report.ok).toBe(true);
    expect(report.problem).toBeNull();
    expect(report.exe).toContain(exe);
    expect(report.models).toContain('models');
    expect(report.python).toContain(python);
    expect(report.sidecar).toContain('text_sidecar.py');
  });

  it('gsv_server 在 runtime/gsv、模型在 runtime/models 的布局也能认', () => {
    const root = join(dir, 'nested');
    file(join(root, 'runtime', 'gsv', exe));
    modelsAt(join(root, 'runtime', 'models'));
    file(join(root, 'runtime', 'python', python));
    file(join(root, 'runtime', 'frontend', 'tools', 'text_sidecar.py'));
    expect(inspectGsvDir(root).ok).toBe(true);
  });

  it('模型不全时列出缺的角色，不把半包当可用', () => {
    const root = join(dir, 'partial-models');
    file(join(root, 'bin', exe));
    file(join(root, 'models', 'gsv-ar-q8.gguf'));
    file(join(root, 'python', python));
    file(join(root, 'tools', 'text_sidecar.py'));
    const report = inspectGsvDir(root);
    expect(report.ok).toBe(false);
    expect(report.problem).toContain('gsv-cond-*.gguf');
    expect(report.problem).toContain('gsv-hubert-*.gguf');
    expect(report.problem).toContain('gsv-refcode*.gguf');
  });

  it('缺 models 时给出具体原因，且不执行任何东西', () => {
    const root = join(dir, 'no-models');
    file(join(root, 'bin', exe));
    file(join(root, 'python', python));
    file(join(root, 'tools', 'text_sidecar.py'));
    const report = inspectGsvDir(root);
    expect(report.ok).toBe(false);
    expect(report.problem).toContain('models');
  });

  it('目录不存在时说明路径，而不是抛错', () => {
    const report = inspectGsvDir(join(dir, 'nope'));
    expect(report.ok).toBe(false);
    expect(report.problem).toContain('目录不存在');
  });

  it('空目录给出缺件清单', () => {
    const root = join(dir, 'empty');
    mkdirSync(root, { recursive: true });
    const report = inspectGsvDir(root);
    expect(report.ok).toBe(false);
    expect(report.problem).toContain('gsv_server');
    expect(report.problem).toContain('文本前端');
  });
});

describe('gsv.cpp 日语词典', () => {
  it('目录结构认识时把自带词典解压进 pyopenjtalk', async () => {
    const root = join(dir, 'ja-root');
    mkdirSync(join(root, 'runtime', 'python', 'Lib', 'site-packages', 'pyopenjtalk'), { recursive: true });
    expect(await ensureJtalkDict(root)).toBe(true);
    expect(existsSync(jtalkDictDir(root))).toBe(true);
  });

  it('不是 gsv.cpp 目录时不动手，返回 false', async () => {
    expect(await ensureJtalkDict(join(dir, 'no-python'))).toBe(false);
  });
});

describe('gsv.cpp 服务进出', () => {
  it('连接已有服务期间停止，旧轮询不会把状态改回 ready/error', async () => {
    const exits: string[] = [];
    const server = new GsvCppServer({ info: () => {}, warn: () => {} } as never, (detail) => exits.push(detail));
    const starting = server.start({
      dir: '', device: 'vulkan', dataDir: dir, allowPaths: [], externalUrl: 'http://127.0.0.1:1',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await server.stop();
    await starting;
    expect(server.state().phase).toBe('stopped');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(server.state().phase).toBe('stopped');
    expect(exits).toEqual([]);
  });
});

describe('gsv.cpp /tts 请求体', () => {
  it('只发 gsv.cpp 认的字段，并开启流式', () => {
    const body = gsvTtsBody(request, { sampleSteps: 4, cfgRate: 0 });
    expect(body).toMatchObject({
      text: request.text,
      text_lang: 'zh',
      ref_audio_path: request.refAudio,
      prompt_text: request.refText,
      prompt_lang: 'zh',
      stream: true,
      media_type: 'wav',
      speed_factor: 1,
      sample_steps: 4,
      cfg_rate: 0,
      seed: 20261014,
    });
    expect(body).not.toHaveProperty('streaming_mode');
    expect(body).not.toHaveProperty('text_split_method');
    expect(body).not.toHaveProperty('batch_size');
    expect(body).not.toHaveProperty('parallel_infer');
    expect(body.fragment_interval).toBe(0.1);
  });

  it('随机种子不发送 seed（交给 gsv.cpp 自己每次重采样）', () => {
    const body = gsvTtsBody({ ...request, seed: -1 }, { sampleSteps: 4, cfgRate: 0 });
    expect(body).not.toHaveProperty('seed');
  });
});

describe('gsv.cpp 启动错误与参数探测', () => {
  it('把常见错误翻成人话', () => {
    expect(gsvFailureHint('vkCreateInstance failed')).toContain('Vulkan');
    expect(gsvFailureHint('failed to load model gsv-ar.gguf')).toContain('模型');
    expect(gsvFailureHint('ggml_vulkan: found 1 Vulkan devices\nfailed to open GGUF file gsv-cond-f16.gguf (No such file)')).toContain('模型');
    expect(gsvFailureHint('ggml_vulkan: found 1 Vulkan devices')).toBeNull();
    expect(gsvFailureHint('ECONNREFUSED 127.0.0.1:9882')).toContain('文本前端');
    expect(gsvFailureHint('EADDRINUSE')).toContain('端口');
    expect(gsvFailureHint('something else')).toBeNull();
  });

  it('按 --help 选参数名，认不出就退回默认', () => {
    expect(pickFlag('--models PATH --allow-path DIR', ['--models', '--model-dir'], '--models')).toBe('--models');
    expect(pickFlag('--model-dir PATH', ['--models', '--model-dir'], '--models')).toBe('--model-dir');
    expect(pickFlag('', ['--models', '--model-dir'], '--models')).toBe('--models');
  });
});
