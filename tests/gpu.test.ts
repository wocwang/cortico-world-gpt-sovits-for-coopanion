import { describe, expect, it } from 'vitest';
import { amdProbeFrom, buildFromRelease, cachedHipDevices, detectGpus, detectNvidia, fallbackToCpu, gpuInfoFrom, gpuNamesFromRegistry, parseHipProbe, parseNvidiaSmiList, pathTooLong, pickHipDevice, pickTier } from '../src/gpu.ts';

const supported = (name: string) => amdProbeFrom([name]);

describe('GPU 设备列表解析', () => {
  it('解析 nvidia-smi -L 的索引与型号', () => {
    const out = [
      'GPU 0: NVIDIA GeForce RTX 5070 Ti (UUID: GPU-1234)',
      'GPU 1: NVIDIA GeForce RTX 4060 (UUID: GPU-abcd)',
    ].join('\n');
    expect(parseNvidiaSmiList(out)).toEqual([
      { index: 0, name: 'NVIDIA GeForce RTX 5070 Ti' },
      { index: 1, name: 'NVIDIA GeForce RTX 4060' },
    ]);
  });

  it('读取 ROCm 缓存设备表（同 gfx 且未过期）', () => {
    const now = 1_000_000;
    const devices = [{ index: 0, arch: 'gfx1036', name: 'iGPU' }, { index: 1, arch: 'gfx1201', name: 'RX 9070' }];
    const raw = JSON.stringify({ gfx: 'gfx1201', index: 1, at: now, devices });
    expect(cachedHipDevices(raw, 'gfx1201', now + 1000)).toEqual(devices);
    expect(cachedHipDevices(raw, 'gfx1100', now + 1000)).toBeNull();
    expect(cachedHipDevices(JSON.stringify({ gfx: 'gfx1201', at: now }), 'gfx1201', now + 1000)).toBeNull();
    expect(cachedHipDevices('not json', 'gfx1201', now)).toBeNull();
  });
});

describe('AMD 显卡识别', () => {
  it('官方列表里的型号落到对应架构', () => {
    expect(supported('AMD Radeon RX 9070 XT')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1201' } });
    expect(supported('AMD Radeon RX 9070')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1201' } });
    expect(supported('AMD Radeon AI PRO R9700')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1201' } });
    expect(supported('AMD Radeon RX 9060 XT')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1200' } });
    expect(supported('AMD Radeon RX 7900 XTX')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1100' } });
    expect(supported('AMD Radeon PRO W7900 Dual Slot')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1100' } });
    expect(supported('AMD Radeon RX 7700')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1101' } });
  });

  it('官方矩阵内、四套内核已覆盖的同架构型号都在名单（#12 触发的补全）', () => {
    expect(supported('AMD Radeon RX 7900 XT')).toMatchObject({ kind: 'supported', gpu: { name: 'Radeon RX 7900 XT', gfx: 'gfx1100' } });
    expect(supported('AMD Radeon RX 7900 GRE')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1100' } });
    expect(supported('AMD Radeon PRO W7800')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1100' } });
    expect(supported('AMD Radeon RX 7800 XT')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1101' } });
    expect(supported('AMD Radeon RX 7700 XT')).toMatchObject({ kind: 'supported', gpu: { name: 'Radeon RX 7700 XT', gfx: 'gfx1101' } });
    expect(supported('AMD Radeon PRO W7700')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1101' } });
    expect(supported('AMD Radeon RX 9070 GRE')).toMatchObject({ kind: 'supported', gpu: { name: 'Radeon RX 9070 GRE', gfx: 'gfx1201' } });
  });

  it('带后缀的型号先于同系列普通型号：XTX / XT / GRE / XT 各归各的名字', () => {
    expect(supported('AMD Radeon RX 7900 XTX')).toMatchObject({ gpu: { name: 'Radeon RX 7900 XTX' } });
    expect(supported('AMD Radeon RX 7900 XT')).toMatchObject({ gpu: { name: 'Radeon RX 7900 XT' } });
    expect(supported('AMD Radeon RX 7700 XT')).toMatchObject({ gpu: { name: 'Radeon RX 7700 XT' } });
    expect(supported('AMD Radeon RX 7700')).toMatchObject({ gpu: { name: 'Radeon RX 7700' } });
    expect(supported('AMD Radeon RX 9070 GRE')).toMatchObject({ gpu: { name: 'Radeon RX 9070 GRE' } });
    expect(supported('AMD Radeon RX 9070')).toMatchObject({ gpu: { name: 'Radeon RX 9070' } });
  });

  it('WMI 名字里的 (TM) 与多余空格不影响识别，面板仍显示原名', () => {
    expect(supported('AMD Radeon (TM) RX 7900 XTX')).toMatchObject({ kind: 'supported', gpu: { name: 'Radeon RX 7900 XTX' } });
    expect(supported('AMD   Radeon    RX   9060   XT')).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1200' } });
    const other = supported('AMD Radeon (TM) RX 6600');
    expect(other).toMatchObject({ kind: 'unsupported', name: 'AMD Radeon (TM) RX 6600' });
  });

  it('列表外的 A 卡（RX 6000 / 7000 低位 / 7600 系）判为不支持', () => {
    expect(supported('AMD Radeon RX 6800 XT')).toMatchObject({ kind: 'unsupported', name: 'AMD Radeon RX 6800 XT' });
    expect(supported('AMD Radeon RX 7600 XT')).toMatchObject({ kind: 'unsupported' });
    expect(supported('AMD Radeon RX 6600')).toMatchObject({ kind: 'unsupported' });
    expect(supported('AMD Radeon(TM) Graphics')).toMatchObject({ kind: 'unsupported' });
  });

  it('没有 A 卡时返回 none，Intel / NVIDIA 不算', () => {
    expect(supported('Intel(R) UHD Graphics 770')).toEqual({ kind: 'none' });
    expect(supported('NVIDIA GeForce RTX 4070')).toEqual({ kind: 'none' });
    expect(amdProbeFrom([])).toEqual({ kind: 'none' });
  });

  it('驱动版本按同名下标带上，缺的给 null', () => {
    const probe = amdProbeFrom(['Intel(R) UHD Graphics', 'AMD Radeon RX 9070'], [null, '32.0.32015.7029']);
    expect(probe).toEqual({ kind: 'supported', gpu: { name: 'Radeon RX 9070', gfx: 'gfx1201' }, driver: '32.0.32015.7029' });
  });
});

describe('核显与回落', () => {
  it('只有核显时标成 integrated，面板不该说「显卡不在支持名单」', () => {
    expect(supported('AMD Radeon(TM) Graphics')).toMatchObject({ kind: 'unsupported', integrated: true });
    expect(supported('AMD Radeon 780M Graphics')).toMatchObject({ kind: 'unsupported', integrated: true });
    expect(supported('AMD Radeon RX 6600')).toMatchObject({ kind: 'unsupported', integrated: false });
  });

  it('只有「自动」选出来的 ROCm 会回落 CPU，显式选择不动', () => {
    expect(fallbackToCpu('auto', 'rocm')).toBe(true);
    expect(fallbackToCpu('rocm', 'rocm')).toBe(false);
    expect(fallbackToCpu('auto', 'cuda')).toBe(false);
    expect(fallbackToCpu('auto', 'cpu')).toBe(false);
  });
});

describe('档位决策', () => {
  const amdSupported = supported('AMD Radeon RX 9070');
  const amdOther = supported('AMD Radeon RX 6600');

  it('显式选择一律尊重，不看硬件', () => {
    expect(pickTier('cpu', true, amdSupported)).toBe('cpu');
    expect(pickTier('cuda', false, amdOther)).toBe('cuda');
    expect(pickTier('rocm', false, amdOther)).toBe('rocm');
  });

  it('自动：NVIDIA 优先，其次官方支持的 A 卡，最后 CPU', () => {
    expect(pickTier('auto', true, amdSupported)).toBe('cuda');
    expect(pickTier('auto', false, amdSupported)).toBe('rocm');
    expect(pickTier('auto', false, amdOther)).toBe('cpu');
    expect(pickTier('auto', false, { kind: 'none' })).toBe('cpu');
  });
});

describe('长路径预检', () => {
  it('按最长相对路径 220 字符算，超过 259 就算超限', () => {
    expect(pathTooLong('D:\\' + 'a'.repeat(37))).toBe(true);
    expect(pathTooLong('D:\\rt')).toBe(false);
  });

  it('默认安装在 Program Files 下的路径本身就超限，必须开长路径', () => {
    expect(pathTooLong('D:\\Program Files\\Coopanion\\data\\home\\runtimes\\gpt-sovits\\e91506f-1\\rocm')).toBe(true);
  });
});

describe('Windows 版本解析', () => {
  it('取 release 的最后一段', () => {
    expect(buildFromRelease('10.0.26200')).toBe(26200);
    expect(buildFromRelease('10.0.19045')).toBe(19045);
    expect(buildFromRelease('')).toBe(0);
  });
});

describe('ROCm 设备探针', () => {
  it('只读 HIPDEVICES 那一行，坏的条目丢掉', () => {
    const out = [
      'some torch warning',
      'HIPDEVICES:[{"index":0,"arch":"gfx1036","name":"iGPU"},{"index":1,"arch":"gfx1201","name":"RX 9070"},{"index":"x"}]',
    ].join('\n');
    expect(parseHipProbe(out)).toEqual([
      { index: 0, arch: 'gfx1036', name: 'iGPU' },
      { index: 1, arch: 'gfx1201', name: 'RX 9070' },
    ]);
  });

  it('没有那一行或不是 JSON 时返回空表', () => {
    expect(parseHipProbe('Traceback (most recent call last): boom')).toEqual([]);
    expect(parseHipProbe('HIPDEVICES:not json')).toEqual([]);
  });

  it('按架构挑索引，带 sramecc 后缀的也算命中', () => {
    const devices = [
      { index: 0, arch: 'gfx1036', name: 'iGPU' },
      { index: 1, arch: 'gfx1201:sramecc+:xnack-', name: 'RX 9070' },
    ];
    expect(pickHipDevice(devices, 'gfx1201')).toBe(1);
    expect(pickHipDevice(devices, 'gfx1100')).toBeNull();
  });
});

describe('非 Windows 的显卡探测', () => {
  it('macOS 不去 spawn powershell / nvidia-smi，直接给「没有独显」', async () => {
    await expect(detectGpus('darwin')).resolves.toEqual({
      nvidia: false,
      amd: { kind: 'none' },
      vendor: null,
      probe: 'ok',
      error: null,
      smiOk: true,
      smiError: null,
    });
    await expect(detectNvidia('darwin')).resolves.toBe(false);
  });

  it('Linux 同理（运行时包只有 win-x64）', async () => {
    await expect(detectGpus('linux')).resolves.toMatchObject({ nvidia: false, amd: { kind: 'none' }, probe: 'ok' });
    await expect(detectNvidia('linux')).resolves.toBe(false);
  });
});

describe('显卡探测失败不再当成「没有独显」（#18）', () => {
  const smiOk = { ok: true, found: false, error: null };
  const smiBroken = { ok: false, found: false, error: 'ENOENT: nvidia-smi' };

  it('WMI 被拒绝、注册表也读不到时标成 failed，而不是 vendor: null 的正常结果', () => {
    const info = gpuInfoFrom([], [], smiOk, { ok: false, error: '1: Access denied' });
    expect(info).toMatchObject({ nvidia: false, vendor: null, probe: 'failed', error: '1: Access denied' });
  });

  it('nvidia-smi 跑不起来时信显卡名：有 NVIDIA 驱动就判 NVIDIA', () => {
    const info = gpuInfoFrom(['NVIDIA GeForce RTX 5060 Laptop GPU', 'Intel(R) UHD Graphics'], [null, null], smiBroken, { ok: false, error: 'Access denied' });
    expect(info).toMatchObject({ nvidia: true, vendor: 'intel', probe: 'failed', smiOk: false });
    expect(info.smiError).toContain('ENOENT');
  });

  it('nvidia-smi 成功但没列出显卡时，不会被显卡名反推成 NVIDIA', () => {
    const info = gpuInfoFrom(['NVIDIA GeForce RTX 4060'], [null], smiOk, { ok: true, error: null });
    expect(info).toMatchObject({ nvidia: false, probe: 'ok', smiOk: true });
  });

  it('注册表兜底读到名字时仍算探测成功，AMD 照常识别', () => {
    const info = gpuInfoFrom(['AMD Radeon RX 9060 XT'], [null], smiOk, { ok: true, error: '1: Access denied' });
    expect(info).toMatchObject({ nvidia: false, vendor: 'amd', probe: 'ok', error: '1: Access denied' });
    expect(info.amd).toMatchObject({ kind: 'supported', gpu: { gfx: 'gfx1200' } });
  });

  it('从 reg query 输出取 DriverDesc，重复项去掉', () => {
    const out = [
      '',
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Video\\{1}\\0000',
      '    DriverDesc    REG_SZ    NVIDIA GeForce RTX 5060 Laptop GPU',
      '',
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Video\\{2}\\0000',
      '    DriverDesc    REG_SZ    Intel(R) UHD Graphics',
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Video\\{3}\\0000',
      '    DriverDesc    REG_SZ    NVIDIA GeForce RTX 5060 Laptop GPU',
    ].join('\r\n');
    expect(gpuNamesFromRegistry(out)).toEqual(['NVIDIA GeForce RTX 5060 Laptop GPU', 'Intel(R) UHD Graphics']);
    expect(gpuNamesFromRegistry('')).toEqual([]);
  });
});
