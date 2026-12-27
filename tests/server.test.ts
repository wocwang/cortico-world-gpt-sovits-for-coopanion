import { describe, expect, it } from 'vitest';
import { cachedHipIndex, cudaStartHint, infererYaml, miopenFallbackMode, PYTHON_ARGS, runtimeEnv, savedMiopenMode, startFailureHint } from '../src/server.ts';

describe('api_v2 配置', () => {
  it('ROCm 档和显卡档一样写 cuda + fp16', () => {
    const rocm = infererYaml('rocm', 'v5turbo');
    expect(rocm).toContain('  device: cuda');
    expect(rocm).toContain('  is_half: true');
    expect(rocm).toContain('  version: v5turbo');
    expect(infererYaml('cuda', 'v5turbo')).toBe(rocm);
  });

  it('CPU 档写 cpu + fp32', () => {
    const cpu = infererYaml('cpu', 'v2ProPlus');
    expect(cpu).toContain('  device: cpu');
    expect(cpu).toContain('  is_half: false');
  });
});

describe('ROCm 子进程环境', () => {
  const miopenDir = 'D:\\data\\gpt-sovits\\miopen';

  it('只给 ROCm 档加 MIOpen 变量，其它档不加', () => {
    expect(runtimeEnv('cuda', { miopenDir, deviceIndex: 1 })).toEqual({});
    expect(runtimeEnv('cpu', { miopenDir, deviceIndex: null })).toEqual({});
  });

  it('ROCm 档压到快速启发式，并使用可写缓存目录', () => {
    expect(runtimeEnv('rocm', { miopenDir, deviceIndex: null })).toEqual({
      MIOPEN_FIND_MODE: 'FAST',
      MIOPEN_USER_DB_PATH: miopenDir,
      MIOPEN_CUSTOM_CACHE_DIR: miopenDir,
    });
  });

  it('需要时把 MIOpen 搜索模式切到 HYBRID', () => {
    expect(runtimeEnv('rocm', { miopenDir, deviceIndex: null, findMode: 'hybrid' }).MIOPEN_FIND_MODE).toBe('HYBRID');
  });

  it('按架构探到独显时只暴露那一块，没探到就不设可见列表', () => {
    expect(runtimeEnv('rocm', { miopenDir, deviceIndex: 1 }).HIP_VISIBLE_DEVICES).toBe('1');
    expect(runtimeEnv('rocm', { miopenDir, deviceIndex: null })).not.toHaveProperty('HIP_VISIBLE_DEVICES');
  });

  it('CUDA 显式选卡写入 CUDA_VISIBLE_DEVICES；未选不设', () => {
    expect(runtimeEnv('cuda', { miopenDir, deviceIndex: null, cudaDeviceIndex: 2 })).toEqual({ CUDA_VISIBLE_DEVICES: '2' });
    expect(runtimeEnv('cuda', { miopenDir, deviceIndex: 1, cudaDeviceIndex: null })).toEqual({});
  });

  it('缺 NLTK 语料时把补齐目录传给每个档位（英文单词要用 cmudict）', () => {
    const nltkDir = 'D:\\data\\gpt-sovits\\nltk_data';
    expect(runtimeEnv('cuda', { miopenDir, deviceIndex: null, nltkDir })).toEqual({ NLTK_DATA: nltkDir });
    expect(runtimeEnv('cpu', { miopenDir, deviceIndex: null, nltkDir })).toEqual({ NLTK_DATA: nltkDir });
    expect(runtimeEnv('rocm', { miopenDir, deviceIndex: 1, nltkDir }).NLTK_DATA).toBe(nltkDir);
  });
});

describe('解释器参数', () => {
  it('用 -s 而不是 -I：隔离模式会掐掉脚本目录和 PYTHONPATH，自备运行时就 import 不到 tools', () => {
    expect(PYTHON_ARGS).toContain('-s');
    expect(PYTHON_ARGS).not.toContain('-I');
    expect(PYTHON_ARGS).toContain('-X');
  });
});

describe('ROCm MIOpen 自动降级', () => {
  it('只有 ROCm + FAST + MIOpen 内部错误才降级到 HYBRID', () => {
    expect(miopenFallbackMode('rocm', 'fast', 'tts failed: miopenStatusInternalError')).toBe('hybrid');
    expect(miopenFallbackMode('rocm', 'hybrid', 'tts failed: miopenStatusInternalError')).toBeNull();
    expect(miopenFallbackMode('cuda', 'fast', 'tts failed: miopenStatusInternalError')).toBeNull();
    expect(miopenFallbackMode('rocm', 'fast', 'ECONNREFUSED')).toBeNull();
  });

  it('按显卡读回 HYBRID 记忆，换卡或文件坏了回 FAST', () => {
    const raw = JSON.stringify({ gfx: 'gfx1101', mode: 'hybrid' });
    expect(savedMiopenMode(raw, 'gfx1101')).toBe('hybrid');
    expect(savedMiopenMode(raw, 'gfx1201')).toBe('fast');
    expect(savedMiopenMode('not json', 'gfx1101')).toBe('fast');
    expect(savedMiopenMode(JSON.stringify({ gfx: 'gfx1101', mode: 'fast' }), 'gfx1101')).toBe('fast');
  });
});

describe('启动失败提示', () => {
  it('缺权重时点名缺哪个文件，并说明 CPU 档要 V2 Pro Plus 那套', () => {
    const hint = startFailureHint([
      'Traceback (most recent call last):',
      "FileNotFoundError: [Errno 2] No such file or directory: 'GPT_SoVITS/pretrained_models/v2Pro/s2Gv2ProPlus.pth'",
    ]);
    expect(hint).toContain('v2Pro/s2Gv2ProPlus.pth');
    expect(hint).toContain('CPU 档');
  });

  it('别的退出原因不加提示', () => {
    expect(startFailureHint(['Address already in use'])).toBe('');
    expect(startFailureHint(['ModuleNotFoundError: No module named "tools"'])).toBe('');
  });
});

describe('CUDA 初始化失败翻译（#16）', () => {
  const oldDriver = 'UserWarning: CUDA initialization: The NVIDIA driver on your system is too old (found version 11040). '
    + 'Please update your GPU driver by downloading and installing a new version from the URL: http://www.nvidia.com/Download/index.aspx';

  it('驱动太旧：点明当前支持的 CUDA 版本、525 下限和替代档', () => {
    const hint = cudaStartHint(oldDriver);
    expect(hint).toContain('驱动太旧');
    expect(hint).toContain('CUDA 11.4');
    expect(hint).toContain('525');
    expect(hint).toContain('CPU');
  });

  it('CUDA 运行时要求更高、找不到设备也各有提示', () => {
    expect(cudaStartHint('RuntimeError: CUDA driver version is insufficient for CUDA runtime version')).toContain('驱动版本');
    expect(cudaStartHint('RuntimeError: Found no NVIDIA driver on your system.')).toContain('设备管理器');
  });

  it('普通报错不乱加提示', () => {
    expect(cudaStartHint('Address already in use')).toBeNull();
    expect(cudaStartHint('ModuleNotFoundError: No module named "gradio"')).toBeNull();
  });

  it('退出提示里带上翻译后的原因，而不是只留原始警告', () => {
    const hint = startFailureHint([oldDriver]);
    expect(hint).toContain('驱动太旧');
    expect(hint.startsWith('（')).toBe(true);
  });
});

describe('设备探针缓存', () => {
  const now = 1_700_000_000_000;
  const raw = JSON.stringify({ gfx: 'gfx1201', index: 1, at: now - 1000 });

  it('同架构且在有效期里就用缓存', () => {
    expect(cachedHipIndex(raw, 'gfx1201', now)).toBe(1);
  });

  it('换架构、过期、坏文件都不用', () => {
    expect(cachedHipIndex(raw, 'gfx1100', now)).toBeNull();
    expect(cachedHipIndex(raw, 'gfx1201', now + 8 * 24 * 3600_000)).toBeNull();
    expect(cachedHipIndex('not json', 'gfx1201', now)).toBeNull();
  });
});
