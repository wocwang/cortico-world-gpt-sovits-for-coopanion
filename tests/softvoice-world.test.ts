import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { stateWords } from '../src/i18n.ts';
import { parseWavHeader } from '../src/synth.ts';
import { wavBytes } from '../src/wav.ts';
import { GptSovitsWorld } from '../src/world.ts';

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterAll(() => {
  // 临时目录不在测试断言范围；交给系统临时目录清理即可（与现有测试一致）。
});
afterEach(() => { vi.unstubAllGlobals(); });

function runtimeDir(opts: { speechOnly?: boolean } = {}): string {
  const root = tempDir('sf-world-rt-');
  const cfg: Record<string, unknown> = {
    dll: 'native/libqwen.dll',
    model: 'models/talker.gguf',
    codec: 'models/codec.gguf',
    dllSha256: '0'.repeat(64),
  };
  if (opts.speechOnly) cfg.speechOnly = { format: 1 };
  writeFileSync(join(root, 'native-runtime.json'), JSON.stringify(cfg));
  mkdirSync(join(root, 'native'), { recursive: true });
  mkdirSync(join(root, 'models'), { recursive: true });
  writeFileSync(join(root, 'native', 'libqwen.dll'), 'dll');
  writeFileSync(join(root, 'models', 'talker.gguf'), 'model');
  writeFileSync(join(root, 'models', 'codec.gguf'), 'codec');
  mkdirSync(join(root, '.runtime-native', 'venv', 'Scripts'), { recursive: true });
  writeFileSync(join(root, '.runtime-native', 'venv', 'Scripts', 'python.exe'), 'py');
  return root;
}

interface FakeSoftvoiceState {
  phase: 'stopped' | 'starting' | 'ready' | 'switching' | 'error';
  url: string | null;
  pid: number | null;
  detail: string | null;
  startMs: number | null;
  voiceKey: string;
  voiceName: string | null;
  frames: number | null;
}

interface FakeSoftvoice {
  spec: unknown[];
  st: FakeSoftvoiceState;
  startCalls: number;
  stopCalls: number;
  switchCalls: Array<{ voiceKey?: string; voicePackDir?: string | null; emotionsManifest?: string | null }>;
  synthCalls: Array<{ text: string; setting: string; emotion?: string }>;
  synthChunks: Buffer[];
  synthErrors: Array<Error | null>;
  synthRetried: boolean;
  synthCacheHit: boolean;
  failVoiceKeys: Set<string>;
  state(): FakeSoftvoiceState;
  snapshot(): FakeSoftvoiceState & { health: null; tail: string[] };
  output(): string[];
  start(spec: Record<string, unknown>): Promise<void>;
  stop(): Promise<void>;
  reload(spec: Record<string, unknown>): Promise<void>;
  switchVoice(patch: { voiceKey?: string; voicePackDir?: string | null; emotionsManifest?: string | null }): Promise<void>;
  synthesize(text: string, setting: string, signal?: AbortSignal, emotion?: string): AsyncGenerator<{ sampleRate: number; pcm: Buffer; retried?: boolean; cacheHit?: boolean }>;
  fails?: boolean;
  readyState?: Partial<FakeSoftvoiceState>;
  stateValue?: FakeSoftvoiceState['phase'];
}

function makeFake(): FakeSoftvoice {
  const fake: FakeSoftvoice = {
    spec: [], startCalls: 0, stopCalls: 0, switchCalls: [], synthCalls: [], synthChunks: [Buffer.from([0x01, 0x00, 0x02, 0x00])],
    synthErrors: [], synthRetried: false, synthCacheHit: false, failVoiceKeys: new Set<string>(),
    st: { phase: 'stopped', url: null, pid: null, detail: null, startMs: null, voiceKey: 'builtin', voiceName: null, frames: null },
    state() { return { ...fake.st }; },
    snapshot() { return { ...fake.st, health: null, tail: [] }; },
    output() { return []; },
    async start(spec) {
      fake.startCalls++;
      fake.spec.push(spec);
      const voiceKey = String(spec.voiceKey ?? 'builtin');
      if (fake.failVoiceKeys.has(voiceKey)) {
        fake.st = {
          phase: 'error', url: null, pid: null, detail: `candidate failed: ${voiceKey}`, startMs: null,
          voiceKey, voiceName: null, frames: null,
        };
        return;
      }
      fake.st = {
        phase: 'ready', url: 'http://127.0.0.1:9999', pid: 123, detail: null, startMs: 10,
        voiceKey, voiceName: 'soft-child-design-2', frames: 55,
        ...(fake.readyState ?? {}),
      };
    },
    async stop() {
      fake.stopCalls++;
      fake.st = { ...fake.st, phase: 'stopped', url: null, pid: null };
    },
    async reload() {},
    async switchVoice(patch) {
      fake.switchCalls.push(patch);
      const key = patch.voiceKey || (patch.voicePackDir ? String(patch.voicePackDir).split(/[\\/]/).filter(Boolean).pop() : 'builtin') || 'builtin';
      if (fake.failVoiceKeys.has(key)) throw new Error(`candidate failed: ${key}`);
      fake.st = {
        phase: 'ready', url: 'http://127.0.0.1:9999', pid: 123, detail: null, startMs: 10,
        voiceKey: key, voiceName: key === 'builtin' ? 'soft-child-design-2' : key, frames: 55,
      };
    },
    async *synthesize(text, setting, signal, emotion) {
      fake.synthCalls.push({ text, setting, emotion });
      const err = fake.synthErrors[fake.synthCalls.length - 1] ?? null;
      if (err) throw err;
      for (const pcm of fake.synthChunks) {
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        yield {
          sampleRate: 24_000, pcm,
          ...(fake.synthRetried ? { retried: true } : {}),
          ...(fake.synthCacheHit ? { cacheHit: true } : {}),
        };
      }
    },
  };
  return fake;
}

function world(mutate: (cfg: GptSovitsConfigSection) => void = () => {}): {
  w: GptSovitsWorld;
  cfg: GptSovitsConfigSection;
  fake: FakeSoftvoice;
  dataDir: string;
} {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.ttsEngine = 'local';
  cfg.localBackend = 'softvoice';
  cfg.autoStart = false;
  cfg.playLocally = true;
  cfg.textLang = 'zh';
  cfg.gsvLeadMs = 2000;
  mutate(cfg);
  const dataDir = tempDir('sf-world-data-');
  const w = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir,
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'sf-world-runtimes'),
    modelsRoot: () => join(tmpdir(), 'sf-world-models'),
    persist: (patch) => { Object.assign(cfg, patch); },
    secret: () => '',
  });
  (w as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  (w as unknown as { player: unknown }).player = {
    write: async () => {}, flush: () => {}, cut: () => {}, close: () => {}, usingSystemPlayer: false,
  };
  const fake = makeFake();
  (w as unknown as { softvoice: unknown }).softvoice = fake;
  return { w, cfg, fake, dataDir };
}

const waitFor = async (check: () => boolean, ms = 1000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe('SoftVoice world 状态与生命周期', () => {
  it('未配置运行时是未安装；便携运行时仅内置音色；完整运行时是已停止', () => {
    const { w, cfg } = world();
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').notInstalled);

    cfg.softvoiceDir = runtimeDir({ speechOnly: true });
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').stopped);
    expect(w.panelState().softvoice.runtime).toMatchObject({ ok: true, full: false, speechOnly: true });
    cfg.softvoiceVoiceId = 'xll-000000000000';
    expect(w.panelState().softvoice.languageUnsupported).toBeNull();
    expect(w.envPromptVars()['sovits.state']).toContain('便携');

    cfg.softvoiceVoiceId = '';
    cfg.softvoiceDir = runtimeDir();
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').stopped);
  });

  it('P3 推荐与语言告警：SoftVoice 可用时先验为 SoftVoice，yue 配置给面板告警', () => {
    const { w, cfg } = readyWorld();
    const ready = w.panelState();
    expect(ready.recommend.choice).toBe('softvoice');
    expect(ready.recommend.prior).toBe('softvoice');
    expect(ready.stats.backend).toBe('softvoice');
    expect(ready.softvoice.languageUnsupported).toBeNull();

    cfg.textLang = 'yue';
    expect(w.panelState().softvoice.languageUnsupported).toBe('yue');
    cfg.textLang = 'ko';
    expect(w.panelState().softvoice.languageUnsupported).toBeNull();
    cfg.textLang = 'zh';
    cfg.softvoiceDir = '';
    const noRuntime = w.panelState();
    expect(noRuntime.recommend.prior).not.toBe('softvoice');
    expect(noRuntime.recommend.source).toBe('prior');
    expect(noRuntime.softvoice.languageUnsupported).toBeNull();
  });

  it('P3 SoftVoice 第三槽统计与推荐：3 句后给出实测，上下文变化后重置推荐', () => {
    const { w, cfg } = readyWorld();
    const priv = w as unknown as { rtfWindows: { softvoice: { add: (s: { chars: number; audioMs: number; synthMs: number; firstMs: number }) => void } } };
    for (let i = 0; i < 3; i++) priv.rtfWindows.softvoice.add({ chars: 10, audioMs: 1000, synthMs: 300, firstMs: 80 });
    const st = w.panelState();
    expect(st.stats).toMatchObject({ backend: 'softvoice', samples: 3 });
    expect(st.stats.rtf).toBeCloseTo(0.3, 5);
    expect(st.recommend.source).toBe('measured');
    expect(st.recommend.choice).toBe('softvoice');
    expect(st.recommend.rtf).toBeCloseTo(0.3, 5);

    // 切换本地后端：推荐状态重置为先验，不沿用之前锁定的 SoftVoice 实测。
    cfg.localBackend = 'torch';
    const after = w.panelState();
    expect(after.recommend.source).toBe('prior');
    expect(after.stats.backend).toBe('torch');
    expect(after.stats.samples).toBe(0);
  });

  it('启动/停止走 SoftvoiceServer，spec 带上目录、音色与 P2 fast 参数', async () => {
    const root = runtimeDir();
    const { w, fake } = world((cfg) => { cfg.softvoiceDir = root; });
    expect(w.panelState().softvoice.dir).toBe(root);
    expect(w.panelState().softvoice.platformSupported).toBe(process.platform === 'win32' || (process.platform === 'darwin' && process.arch === 'arm64'));

    await w.invoke('voice', 'start', []);
    await waitFor(() => fake.startCalls === 1 && w.panelState().softvoice.server.phase === 'ready');
    expect(fake.spec[0]).toMatchObject({
      dir: root,
      voiceKey: 'builtin',
      voicePackDir: null,
      refPadFrames: 8,
      flashAttention: true,
      cache: true,
      gateMode: 'fast',
    });
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').available);
    expect(w.webUi('zh').lamps?.[0]?.state).toBe('online');

    await w.invoke('voice', 'stop', []);
    expect(fake.stopCalls).toBeGreaterThan(0);
    expect(w.panelState().softvoice.server.phase).toBe('stopped');
  });

  it('SoftVoice 设备显式选择写入配置并随 spec 传入 worker；面板回显设备与实际值', async () => {
    const root = runtimeDir();
    const { w, cfg, fake } = world((c) => { c.softvoiceDir = root; });
    (fake as unknown as { snapshot: () => unknown }).snapshot = () => ({
      ...fake.st,
      health: {
        device: 'NVIDIA GeForce RTX 4060',
        devices: [{ index: 0, name: 'NVIDIA GeForce RTX 4060', kind: 'discrete' }],
      },
      tail: [],
    });
    await w.invoke('voice', 'softvoiceSetDevice', ['NVIDIA GeForce RTX 4060']);
    expect(cfg.softvoiceDevice).toBe('NVIDIA GeForce RTX 4060');
    const st = w.panelState().softvoice;
    expect(st.deviceSelected).toBe('NVIDIA GeForce RTX 4060');
    expect(st.deviceActual).toBe('NVIDIA GeForce RTX 4060');
    expect(st.devices).toEqual([{ index: 0, name: 'NVIDIA GeForce RTX 4060', kind: 'discrete' }]);
    await w.invoke('voice', 'start', []);
    await waitFor(() => fake.startCalls === 1 && w.panelState().softvoice.server.phase === 'ready');
    expect(fake.spec[0]).toMatchObject({ device: 'NVIDIA GeForce RTX 4060' });
  });

  it('PyTorch 显式显卡选择写入配置并通过 panelState 回显；CPU 档不适用', async () => {
    const { w, cfg } = world((c) => {
      c.localBackend = 'torch';
      c.tier = 'cuda';
    });
    await w.invoke('voice', 'setTorchDevice', ['1']);
    expect(cfg.torchDevice).toBe('1');
    expect(w.panelState().torchDevice.selected).toBe('1');
    await w.invoke('voice', 'setTorchDevice', ['bad']);
    expect(cfg.torchDevice).toBe('');
    cfg.tier = 'cpu';
    expect(w.panelState().torchDevice).toMatchObject({ selected: '', devices: [] });
  });

  it('闲置休眠停 worker，下一句可重新拉起；trainerGate 拒绝训练', async () => {
    const root = runtimeDir();
    const { w, fake, cfg } = world((c) => {
      c.softvoiceDir = root;
      c.idleMinutes = 1;
    });
    await w.invoke('voice', 'start', []);
    await waitFor(() => w.panelState().softvoice.server.phase === 'ready');
    await (w as unknown as { sleep: () => Promise<void> }).sleep();
    expect(fake.stopCalls).toBe(1);
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').asleep);

    await w.invoke('voice', 'start', []);
    await waitFor(() => fake.startCalls === 2 && w.panelState().softvoice.server.phase === 'ready');
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').available);
    expect(cfg.softvoiceDir).toBe(root);
    expect(() => (w as unknown as { trainerGate: () => unknown }).trainerGate()).toThrow(/SoftVoice/);
  });

  it('SoftVoice 下 leadTargetMs 恒为 0、播放预缓冲比例 0，不被 gsv 2000ms 影响', () => {
    const { w } = world((cfg) => { cfg.softvoiceDir = runtimeDir(); cfg.gsvLeadMs = 2000; });
    const priv = w as unknown as {
      leadTargetMs: (s: string, silent: boolean) => number;
      effectivePlaybackLeadRatio: () => number;
    };
    expect(priv.leadTargetMs('你好', false)).toBe(0);
    expect(priv.effectivePlaybackLeadRatio()).toBe(0);
  });

  it('全局路径提示只检查模型/运行时目录（方案 A：SoftVoice 硬拒绝，其余仅提示）', () => {
    const { w, cfg } = readyWorld();
    expect(w.panelState().pathWarnings).toEqual([]);
    cfg.runtimeDir = 'D:\\中文\\GPTSoVITS';
    cfg.gsvCppDir = 'D:\\语音\\gsv';
    const cnRoot = join(tempDir('sf-world-cn-'), '中文运行时');
    renameSync(runtimeDir(), cnRoot);
    cfg.softvoiceDir = cnRoot;
    const warnings = w.panelState().pathWarnings;
    expect(warnings.map((x) => x.target)).toEqual(['runtimeDir', 'gsvCppDir', 'softvoiceDir']);
    expect(warnings[0]!.path).toContain('中文');
    expect(w.envPromptVars()['sovits.state']).toContain('非 ASCII');
    // 权重/参考音频/保存目录不在检查范围
    cfg.weights = { gpt: 'D:\\中文\\a.ckpt', sovits: 'D:\\中文\\a.pth' };
    cfg.saveDir = 'D:\\中文\\saved';
    cfg.voice.audio = 'D:\\中文\\ref.wav';
    expect(w.panelState().pathWarnings.map((x) => x.target)).toEqual(['runtimeDir', 'gsvCppDir', 'softvoiceDir']);
  });

  it('低内存自动休眠：低于阈值且空闲时停掉 SoftVoice，标记原因并可被下一句唤醒清除', async () => {
    const { w, cfg, fake } = readyWorld();
    cfg.lowMemorySleepMiB = 2048;
    const logs: string[] = [];
    (w as unknown as { log: unknown }).log = { info: (...a: unknown[]) => logs.push(String(a[0])), warn: () => {} };
    const maybeSleep = (w as unknown as { maybeSleepForLowMemory: (bytes?: number) => Promise<boolean> }).maybeSleepForLowMemory.bind(w);
    expect(await maybeSleep(4096 * 1024 * 1024)).toBe(false);
    expect(w.panelState().sleepReason).toBeNull();
    expect(fake.stopCalls).toBe(0);
    expect(await maybeSleep(1024 * 1024 * 1024)).toBe(true);
    expect(fake.stopCalls).toBeGreaterThan(0);
    expect(w.panelState().sleepReason).toBe('low-memory');
    expect(logs.some((m) => m.includes('可用内存低于阈值'))).toBe(true);
    expect(w.envPromptVars()['sovits.state']).toContain('可用内存低');
    await w.invoke('voice', 'start', []);
    await waitFor(() => w.panelState().softvoice.server.phase === 'ready');
    expect(w.panelState().sleepReason).toBeNull();
  });

  it('低内存自动休眠：阈值 0 / 云端 / 忙碌时不触发', async () => {
    const off = readyWorld();
    off.cfg.lowMemorySleepMiB = 0;
    const sleepOff = (off.w as unknown as { maybeSleepForLowMemory: (bytes?: number) => Promise<boolean> }).maybeSleepForLowMemory.bind(off.w);
    expect(await sleepOff(0)).toBe(false);
    expect(off.fake.stopCalls).toBe(0);

    const cloud = world((c) => { c.ttsEngine = 'cloud'; c.lowMemorySleepMiB = 2048; });
    const sleepCloud = (cloud.w as unknown as { maybeSleepForLowMemory: (bytes?: number) => Promise<boolean> }).maybeSleepForLowMemory.bind(cloud.w);
    expect(await sleepCloud(0)).toBe(false);

    const busy = readyWorld();
    busy.cfg.lowMemorySleepMiB = 2048;
    const sleepBusy = (busy.w as unknown as { maybeSleepForLowMemory: (bytes?: number) => Promise<boolean> }).maybeSleepForLowMemory.bind(busy.w);
    const priv = busy.w as unknown as { pumping: boolean; current: AbortController | null; queue: unknown[] };
    priv.pumping = true;
    expect(await sleepBusy(0)).toBe(false);
    priv.pumping = false;
    priv.current = new AbortController();
    expect(await sleepBusy(0)).toBe(false);
    priv.current = null;
    priv.queue.push({});
    expect(await sleepBusy(0)).toBe(false);
    priv.queue.length = 0;
    expect(busy.fake.stopCalls).toBe(0);
    expect(busy.w.panelState().sleepReason).toBeNull();
  });

  it('低内存自动休眠对 PyTorch 本地服务同样生效（复用同一 sleep 逻辑）', async () => {
    const { w, cfg } = world((c) => { c.localBackend = 'torch'; c.lowMemorySleepMiB = 2048; });
    let stopped = 0;
    (w as unknown as { server: unknown }).server = {
      state: () => ({ phase: 'ready', url: 'http://127.0.0.1:1', pid: 1, detail: null, startMs: 1 }),
      stop: async () => { stopped += 1; },
      output: () => [],
    };
    const maybeSleep = (w as unknown as { maybeSleepForLowMemory: (bytes?: number) => Promise<boolean> }).maybeSleepForLowMemory.bind(w);
    expect(await maybeSleep(512 * 1024 * 1024)).toBe(true);
    expect(stopped).toBe(1);
    expect(w.panelState().sleepReason).toBe('low-memory');
  });

  it('统一播放策略 leadTargetMs：auto/continuous/early 在 SoftVoice / gsv / PyTorch 下的门槛', () => {
    const { w, cfg } = world();
    const lead = (text = '你好。', silent = false): number =>
      (w as unknown as { leadTargetMs: (t: string, s: boolean) => number }).leadTargetMs(text, silent);
    expect(lead()).toBe(0);
    cfg.playbackMode = 'continuous';
    expect(lead()).toBe(800);
    expect(lead('你好。', true)).toBe(0);
    cfg.playbackMode = 'early';
    expect(lead()).toBe(0);

    cfg.localBackend = 'gsv-cpp';
    cfg.playbackMode = 'auto';
    cfg.gsvLeadMs = 800;
    expect(lead()).toBe(800);
    cfg.playbackMode = 'continuous';
    cfg.gsvLeadMs = 200;
    expect(lead()).toBe(800);
    cfg.gsvLeadMs = 1200;
    expect(lead()).toBe(1200);
    cfg.playbackMode = 'early';
    expect(lead()).toBe(0);

    cfg.localBackend = 'torch';
    cfg.playbackMode = 'continuous';
    expect(lead('你好。')).toBe(1000);
    cfg.playbackMode = 'auto';
    expect(lead('你好。')).toBe(0);
    cfg.playbackMode = 'early';
    expect(lead('你好。')).toBe(0);
  });

  it('环境提示词语言说明：按引擎区分支持语言、目标语言与翻译/回退状态', () => {
    const { w, cfg } = readyWorld();
    cfg.textLang = 'de';
    cfg.translateEndpoint = 'https://tr.example/v1';
    cfg.translateModel = 'm';
    cfg.promptLanguage = 'zh';
    const zh = w.envPromptVars()['sovits.languageStatus'];
    expect(zh).toContain('SoftVoice');
    expect(zh).toContain('10 种');
    expect(zh).toContain('德语');
    expect(zh).toContain('翻译模型已就绪');
    expect(zh).toContain('回退');
    expect(w.envPromptVars()['sovits.prompt']).toContain('翻译模型已就绪');
    cfg.promptLanguage = 'en';
    expect(w.envPromptVars()['sovits.languageStatus']).toContain('Current target language: de');
    cfg.translateEndpoint = '';
    const noTrans = w.envPromptVars()['sovits.languageStatus'];
    expect(noTrans).toContain('no translation model is configured');
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    expect(tool.description).toContain('SoftVoice');
    expect(tool.description).toContain('no translation model is configured');
    cfg.localBackend = 'torch';
    expect(w.envPromptVars()['sovits.languageStatus']).toContain('PyTorch / gsv.cpp');
    cfg.ttsEngine = 'cloud';
    const cloudStatus = w.envPromptVars()['sovits.languageStatus'];
    expect(cloudStatus).toContain('cloud engine');
    expect(cloudStatus).toContain('auto/zh/yue/en/ja');
    expect(cloudStatus).toContain('SoftVoice-only');
  });

  it('导出脱敏诊断包：包含平台/引擎/设备/统计/日志，不含密钥、聊天原文与音频', async () => {
    const { w, cfg } = readyWorld();
    cfg.httpToken = 'super-secret-token';
    cfg.rvc.token = 'rvc-secret';
    cfg.cloudKeyMask = 'sk-masked';
    cfg.translateEndpoint = 'https://tr.example/v1';
    cfg.translateModel = 'm';
    cfg.translateApiKeySecret = 'MY_SECRET_NAME';
    (w as unknown as { lastSpoken: unknown }).lastSpoken = { text: 'SECRET_CHAT_LINE', translated: false, at: new Date().toISOString() };
    const res = await w.invoke('voice', 'diagExport', []) as { path: string; bytes: number };
    expect(res.bytes).toBeGreaterThan(0);
    const raw = readFileSync(res.path, 'utf8');
    expect(raw).toContain('"format": 1');
    expect(raw).toContain('"softvoice"');
    expect(raw).toContain('"verifyCache"');
    expect(raw).not.toContain('super-secret-token');
    expect(raw).not.toContain('rvc-secret');
    expect(raw).not.toContain('MY_SECRET_NAME');
    expect(raw).not.toContain('SECRET_CHAT_LINE');
    expect(raw).not.toContain('sk-masked');
    rmSync(res.path, { force: true });
  });

  it('随包内置预设音色仅 dfy；退役 female/male/xll 旧副本、选中配置与情绪自动清理', async () => {
    const { w, cfg, fake, dataDir } = readyWorld((c) => { c.softvoiceVoiceId = 'female-8a3a3d8cf04d'; });
    const root = join(dataDir, 'softvoice', 'voices');
    for (const key of ['female-8a3a3d8cf04d', 'male-2a09a33f5afa', 'xll-8b209ac77575']) {
      mkdirSync(join(root, key), { recursive: true });
      writeFileSync(join(root, key, 'voice.json'), '{}');
    }
    const retiredEmotionAudio = join(dataDir, 'retired-emotion.wav');
    const retiredXllAudio = join(dataDir, 'retired-xll.wav');
    writeFileSync(retiredEmotionAudio, 'wav');
    writeFileSync(retiredXllAudio, 'wav');
    cfg.emotions = [
      { id: 'retired', voice: 'female-8a3a3d8cf04d', name: '开心', audio: retiredEmotionAudio, text: '你好' },
      { id: 'retired-xll', voice: 'xll-8b209ac77575', name: '平静', audio: retiredXllAudio, text: '你好' },
      { id: 'kept', voice: 'dfy-fc52b647f817', name: '温柔', audio: join(dataDir, 'kept-emotion.wav'), text: '你好' },
    ];
    const st = w.panelState();
    expect(st.softvoice.presets.map((p) => p.id)).toEqual(['dfy']);
    expect(st.softvoice.presets.every((p) => p.valid && p.language === 'Chinese')).toBe(true);
    expect(st.softvoice.voices).toEqual([]);
    expect(cfg.softvoiceVoiceId).toBe('');
    expect(st.softvoice.voiceKey).toBe('builtin');
    expect(cfg.emotions.map((e) => e.id)).toEqual(['kept']);
    expect(existsSync(retiredEmotionAudio)).toBe(false);
    expect(existsSync(retiredXllAudio)).toBe(false);
    expect(existsSync(join(root, 'female-8a3a3d8cf04d'))).toBe(false);
    expect(existsSync(join(root, 'male-2a09a33f5afa'))).toBe(false);
    expect(existsSync(join(root, 'xll-8b209ac77575'))).toBe(false);
    const dfy = st.softvoice.presets.find((p) => p.id === 'dfy')!;
    expect(dfy.duration).toBeGreaterThan(5);
    await expect(w.invoke('voice', 'softvoiceRemoveVoice', [dfy.key])).rejects.toThrow(/预设/);
    await w.invoke('voice', 'softvoiceUseVoice', [dfy.key]);
    expect(cfg.softvoiceVoiceId).toBe(dfy.key);
    expect(fake.spec.at(-1)).toMatchObject({ voiceKey: dfy.key, voicePackDir: dfy.dir });
  });

  it('panelState 返回 softvoice 状态块与内置音色信息', () => {
    const root = runtimeDir();
    const { w } = world((cfg) => { cfg.softvoiceDir = root; });
    const state = w.panelState();
    expect(state.softvoice.builtin).toEqual({ key: 'builtin', name: 'soft-child-design-2' });
    expect(state.softvoice.runtime?.ok).toBe(true);
    expect(state.softvoice.voices).toEqual([]);
    expect(state.softvoice.server.phase).toBe('stopped');
    expect(state.softvoice.job.bytes).toBeGreaterThan(0);
  });
});

function readyWorld(mutate: (cfg: GptSovitsConfigSection) => void = () => {}): ReturnType<typeof world> {
  const h = world((cfg) => {
    cfg.softvoiceDir = runtimeDir();
    mutate(cfg);
  });
  h.fake.st = {
    phase: 'ready', url: 'http://127.0.0.1:9999', pid: 123, detail: null, startMs: 10,
    voiceKey: 'builtin', voiceName: 'soft-child-design-2', frames: 55,
  };
  (h.w as unknown as { warmed: boolean }).warmed = true;
  return h;
}

describe('SoftVoice 播放与 HTTP /tts 链路', () => {
  it('sovits_speak 走现有 pump/playLine/player 链路，不要求 GPT voice、不调 applyWeights', async () => {
    const { w, fake } = readyWorld();
    (w as unknown as { voice: () => null }).voice = () => null;
    (w as unknown as { applyWeights: () => Promise<void> }).applyWeights = async () => {
      throw new Error('SoftVoice 不应调用 applyWeights');
    };
    const writes: Array<{ rate: number; pcm: Buffer; gain: number }> = [];
    (w as unknown as { player: unknown }).player = {
      write: async (rate: number, pcm: Buffer, gain: number) => { writes.push({ rate, pcm, gain }); },
      flush: () => {}, cut: () => {}, close: () => {}, usingSystemPlayer: false,
    };
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    const out = await tool.handler({ text: '你好' }, {} as never) as { text: string; failed?: boolean };
    expect(out.text).toContain('Said');
    expect(out.failed).toBeUndefined();
    await waitFor(() => writes.length > 0);
    expect(fake.synthCalls[0]).toEqual({ text: '你好', setting: 'zh' });
    expect(writes[0]).toMatchObject({ rate: 24_000, gain: 1 });
    expect(writes[0]!.pcm).toEqual(Buffer.from([0x01, 0x00, 0x02, 0x00]));
  });

  it('HTTP /tts 走 SoftVoice 合成：忽略 voice/speed/seed 并返回 24 kHz WAV', async () => {
    const { w, fake } = readyWorld();
    const warns: string[] = [];
    (w as unknown as { log: unknown }).log = {
      warn: (msg: string) => { warns.push(msg); }, info: () => {},
    };
    fake.synthChunks = [Buffer.alloc(2400, 1)];
    const result = await (w as unknown as {
      synthesizeForApi: (job: { text: string; voice?: string; speed?: number; seed?: number }, signal: AbortSignal) => Promise<{ wav: Buffer }>;
    }).synthesizeForApi({ text: '你好', voice: 'other-voice', speed: 1.2, seed: 7 }, new AbortController().signal);
    const head = parseWavHeader(result.wav);
    expect(head?.sampleRate).toBe(24_000);
    expect(head?.channels).toBe(1);
    expect(fake.synthCalls).toEqual([{ text: '你好', setting: 'zh' }]);
    expect(warns.some((m) => m.includes('voice'))).toBe(true);
    expect(warns.some((m) => m.includes('speed'))).toBe(true);
    expect(warns.some((m) => m.includes('seed'))).toBe(true);
  });

  it('起声同步优先等 RtAudio 真首帧回调：回调未触发前 sovits_speak 不返回，触发后才放行', async () => {
    const { w, fake } = readyWorld();
    const frameCbs: Array<() => void> = [];
    (w as unknown as { player: unknown }).player = {
      usesSystemPlayer: false,
      hasFramePlayback: true,
      write: async (_rate: number, _pcm: Buffer, _gain: number, onFirstFrame?: () => void) => {
        if (onFirstFrame) frameCbs.push(onFirstFrame);
        return 0;
      },
      flush: () => 0, cut: () => {}, close: () => {},
    };
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    let settled = false;
    const pending = tool.handler({ text: '你好' }, {} as never).then((r) => {
      settled = true;
      return r as { text: string; failed?: boolean };
    });
    await waitFor(() => frameCbs.length > 0 && fake.synthCalls.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(settled).toBe(false);
    frameCbs.forEach((cb) => cb());
    const out = await pending;
    expect(settled).toBe(true);
    expect(out.failed).toBeUndefined();
  });

  it('等真首帧期间 hush 立即结束 sovits_speak 等待', async () => {
    const { w, fake } = readyWorld();
    const frameCbs: Array<() => void> = [];
    (w as unknown as { player: unknown }).player = {
      usesSystemPlayer: false,
      hasFramePlayback: true,
      write: async (_rate: number, _pcm: Buffer, _gain: number, onFirstFrame?: () => void) => {
        if (onFirstFrame) frameCbs.push(onFirstFrame);
        return 0;
      },
      flush: () => 0, cut: () => {}, close: () => {},
    };
    const speak = w.tools().find((t) => t.name === 'sovits_speak')!;
    const hush = w.tools().find((t) => t.name === 'sovits_hush')!;
    const pending = speak.handler({ text: '你好' }, {} as never) as Promise<{ text: string; failed?: boolean }>;
    await waitFor(() => frameCbs.length > 0 && fake.synthCalls.length > 0);
    await hush.handler({}, {} as never);
    const out = await pending;
    expect(out.text).toContain('Speaking');
  });

  it('显式 10 种语言可用；yue 提前拒绝且不调用 worker', async () => {
    const { w, fake } = readyWorld();
    const writes: Buffer[] = [];
    (w as unknown as { player: unknown }).player = {
      write: async (_rate: number, pcm: Buffer) => { writes.push(pcm); },
      flush: () => {}, cut: () => {}, close: () => {}, usingSystemPlayer: false,
    };
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    const langParam = (tool.parameters as { properties: Record<string, { description?: string }> }).properties.lang!;
    expect(langParam.description).toContain('supports zh, ja, en, ko, de, fr, es, it, ru and pt');
    const en = await tool.handler({ text: 'hello', lang: 'en' }, {} as never) as { text: string; failed?: boolean };
    expect(en.failed).toBeUndefined();
    await waitFor(() => writes.length > 0);
    expect(fake.synthCalls[0]).toEqual({ text: 'hello', setting: 'en' });
    fake.synthChunks = [Buffer.alloc(2400, 1)];
    await (w as unknown as {
      synthesizeForApi: (job: { text: string; lang: 'ja' | 'ko' | 'de' | 'pt' }, signal: AbortSignal) => Promise<{ wav: Buffer }>;
    }).synthesizeForApi({ text: 'こんにちは', lang: 'ja' }, new AbortController().signal);
    expect(fake.synthCalls[1]).toEqual({ text: 'こんにちは', setting: 'ja' });
    for (const [lang, text] of [['ko', '안녕하세요'], ['de', 'Hallo'], ['pt', 'Olá']] as const) {
      await (w as unknown as {
        synthesizeForApi: (job: { text: string; lang: typeof lang }, signal: AbortSignal) => Promise<{ wav: Buffer }>;
      }).synthesizeForApi({ text, lang }, new AbortController().signal);
    }
    expect(fake.synthCalls.slice(2).map((c) => c.setting)).toEqual(['ko', 'de', 'pt']);

    fake.synthCalls = [];
    const out = await tool.handler({ text: '你好', lang: 'yue' }, {} as never) as { text: string; failed?: boolean };
    expect(out.failed).toBe(true);
    expect(out.text).toContain('当前支持中文、英语、日语、韩语');
    expect(out.text).toContain('不支持 粤语');
    await expect((w as unknown as {
      synthesizeForApi: (job: { text: string; lang: 'yue' }, signal: AbortSignal) => Promise<unknown>;
    }).synthesizeForApi({ text: '你好', lang: 'yue' }, new AbortController().signal)).rejects.toThrow(/不支持 粤语/);
    expect(fake.synthCalls).toHaveLength(0);
  });

  it('非 SoftVoice 本地引擎拒绝 de 等 6 种仅 SoftVoice 语言并给面板告警', async () => {
    const { w, cfg } = world((c) => {
      c.textLang = 'de';
      c.localBackend = 'torch';
    });
    expect(w.panelState().languageUnsupported).toBe('de');
    expect(w.panelState().softvoice.languageUnsupported).toBeNull();
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    const out = await tool.handler({ text: 'Hallo', lang: 'de' }, {} as never) as { text: string; failed?: boolean };
    expect(out.failed).toBe(true);
    expect(out.text).toContain('仅在 SoftVoice');
    await expect((w as unknown as {
      synthesizeForApi: (job: { text: string; lang: 'de' }, signal: AbortSignal) => Promise<unknown>;
    }).synthesizeForApi({ text: 'Hallo', lang: 'de' }, new AbortController().signal)).rejects.toThrow(/仅在 SoftVoice/);
    cfg.textLang = 'zh';
    expect(w.panelState().languageUnsupported).toBeNull();
  });

  it('云端同样不接受 de 等 6 种仅 SoftVoice 语言并给面板告警', async () => {
    const { w } = world((c) => {
      c.ttsEngine = 'cloud';
      c.textLang = 'de';
    });
    expect(w.panelState().languageUnsupported).toBe('de');
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    const out = await tool.handler({ text: 'Hallo', lang: 'de' }, {} as never) as { text: string; failed?: boolean };
    expect(out.failed).toBe(true);
    expect(out.text).toContain('仅在 SoftVoice');
    await expect((w as unknown as {
      synthesizeForApi: (job: { text: string; lang: 'de' }, signal: AbortSignal) => Promise<unknown>;
    }).synthesizeForApi({ text: 'Hallo', lang: 'de' }, new AbortController().signal)).rejects.toThrow(/仅在 SoftVoice/);
  });

  it('SoftVoice 翻译失败时按原文语言（zh）回退合成，不用目标语言嗓音硬读原文', async () => {
    const { w, cfg, fake } = readyWorld();
    cfg.textLang = 'de';
    cfg.translateEndpoint = 'https://translate.example/v1';
    cfg.translateModel = 'm';
    const fetchMock = vi.fn(async () => new Response('bad', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const writes: Buffer[] = [];
    (w as unknown as { player: unknown }).player = {
      write: async (_rate: number, pcm: Buffer) => { writes.push(pcm); },
      flush: () => {}, cut: () => {}, close: () => {}, usingSystemPlayer: false,
    };
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    const out = await tool.handler({ text: '你好' }, {} as never) as { text: string; failed?: boolean };
    expect(out.failed).toBeUndefined();
    await waitFor(() => writes.length > 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fake.synthCalls[0]).toEqual({ text: '你好', setting: 'zh' });
    expect(out.text).toContain('你好');
    expect(out.text).not.toContain('German translation');
  });

  it('翻译后的英/日文本能送入 SoftVoice（早校验不拦截显式目标语言）', async () => {
    const { w, fake } = readyWorld();
    const writes: Buffer[] = [];
    (w as unknown as { player: unknown }).player = {
      write: async (_rate: number, pcm: Buffer) => { writes.push(pcm); },
      flush: () => {}, cut: () => {}, close: () => {}, usingSystemPlayer: false,
    };
    (w as unknown as { prepareSpeechText: (text: string, lang: string) => Promise<{ text: string; lang: string; translated: boolean }> }).prepareSpeechText =
      async (_text, lang) => ({ text: lang === 'en' ? 'Hello there.' : 'こんにちは。', lang, translated: true });
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    const en = await tool.handler({ text: '你好', lang: 'en' }, {} as never) as { text: string; failed?: boolean };
    expect(en.failed).toBeUndefined();
    await waitFor(() => writes.length > 0);
    expect(fake.synthCalls[0]).toEqual({ text: 'Hello there.', setting: 'en' });
    const ja = await tool.handler({ text: '你好', lang: 'ja' }, {} as never) as { text: string; failed?: boolean };
    expect(ja.failed).toBeUndefined();
    await waitFor(() => writes.length > 1);
    expect(fake.synthCalls[1]).toEqual({ text: 'こんにちは。', setting: 'ja' });
  });

  it('确定性错误不重试；连接断开重试一次；429 重试样本不计入 RTF', async () => {
    const { w, fake } = readyWorld();
    const writes: Buffer[] = [];
    (w as unknown as { player: unknown }).player = {
      write: async (_rate: number, pcm: Buffer) => { writes.push(pcm); },
      flush: () => {}, cut: () => {}, close: () => {}, usingSystemPlayer: false,
    };
    fake.synthErrors = [new Error('unsupported language')];
    await w.invoke('voice', 'test', ['你好']);
    await waitFor(() => (w.panelState().lastError ?? '').includes('unsupported language'));
    expect(fake.synthCalls).toHaveLength(1);

    fake.synthCalls = [];
    fake.synthErrors = [new Error('SoftVoice 连接失败：terminated'), null];
    await w.invoke('voice', 'test', ['再来']);
    await waitFor(() => writes.length > 0 && fake.synthCalls.length === 2);
    expect(fake.synthCalls).toHaveLength(2);
    expect(w.panelState().lastError).toBeNull();

    // 429 重试标记：API 样本不计入 softvoice 统计窗口。
    fake.synthCalls = [];
    fake.synthErrors = [];
    fake.synthRetried = true;
    (w as unknown as { statsColdStart: boolean }).statsColdStart = false;
    await (w as unknown as {
      synthesizeForApi: (job: { text: string }, signal: AbortSignal) => Promise<unknown>;
    }).synthesizeForApi({ text: '有缓存重试' }, new AbortController().signal);
    expect(w.panelState().stats.samples).toBe(0);

    // P2 整句缓存命中：正常成功、非重试，但同样不进 RTF 窗口。
    fake.synthRetried = false;
    fake.synthCacheHit = true;
    await (w as unknown as {
      synthesizeForApi: (job: { text: string }, signal: AbortSignal) => Promise<unknown>;
    }).synthesizeForApi({ text: '命中缓存' }, new AbortController().signal);
    expect(w.panelState().stats.samples).toBe(0);
  });
});

function voiceWav(seconds = 4): Buffer {
  const pcm = Buffer.alloc(24_000 * seconds * 2);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i % 4 === 0 ? 1200 : -1200, i);
  return wavBytes(pcm, 24_000);
}

/** 48 kHz 立体声 16-bit WAV：用来验证创建音色包/情绪参考时自动重采样。 */
function stereo48Wav(seconds = 4): Buffer {
  const frames = 48_000 * seconds;
  const pcm = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48_000) * 12000);
    pcm.writeInt16LE(v, i * 4);
    pcm.writeInt16LE(v, i * 4 + 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(2, 22);
  head.writeUInt32LE(48_000, 24);
  head.writeUInt32LE(48_000 * 4, 28);
  head.writeUInt16LE(4, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

describe('SoftVoice 音色包、切换事务与配置重载', () => {
  it('从 WAV 创建 / 导入 / 删除音色包，激活包拒绝删除', async () => {
    const { w, cfg, fake } = readyWorld();
    const b64 = voiceWav().toString('base64');
    const created = await w.invoke('voice', 'softvoiceCreate', [b64, '小雨', '今天也辛苦啦。', 'xiaoyu']) as {
      softvoice: { voices: Array<{ key: string; name: string; valid: boolean }> };
    };
    const pack = created.softvoice.voices.find((v) => v.key.startsWith('xiaoyu-'))!;
    expect(pack).toBeTruthy();
    expect(created.softvoice.voices[0]).toMatchObject({ key: pack.key, name: '小雨', valid: true });

    fake.failVoiceKeys.clear();
    const switched = await w.invoke('voice', 'softvoiceUseVoice', [pack.key]) as {
      softvoice: { activeVoiceKey: string; lastSwitchError: string | null; switching: boolean };
    };
    expect(cfg.softvoiceVoiceId).toBe(pack.key);
    expect(fake.spec.at(-1)).toMatchObject({ voiceKey: pack.key });
    expect(switched.softvoice.activeVoiceKey).toBe(pack.key);
    expect(switched.softvoice.lastSwitchError).toBeNull();
    expect(switched.softvoice.switching).toBe(false);

    await expect(w.invoke('voice', 'softvoiceRemoveVoice', [pack.key])).rejects.toThrow(/不能删除|激活/);
    await w.invoke('voice', 'softvoiceUseVoice', ['builtin']);
    expect(cfg.softvoiceVoiceId).toBe('');
    await w.invoke('voice', 'softvoiceRemoveVoice', [pack.key]);
    expect(w.panelState().softvoice.voices).toHaveLength(0);
  });

  it('从 WAV 创建按台本自动判断参考语言（无需选择），工具说明不再误称仅支持中文', async () => {
    const { w } = readyWorld();
    const b64 = voiceWav().toString('base64');
    const created = await w.invoke('voice', 'softvoiceCreate', [b64, 'ゆい', 'おはようございます。', 'yui']) as {
      softvoice: { voices: Array<{ key: string; language: string; valid: boolean }> };
    };
    expect(created.softvoice.voices[0]).toMatchObject({ name: 'ゆい', language: 'Japanese', valid: true });
    await expect(w.invoke('voice', 'softvoiceCreate', [b64, 'bad', 'hello', 'badlang', 'Korean'])).rejects.toThrow(/仅支持/);
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    const langParam = (tool.parameters as { properties: Record<string, { description?: string }> }).properties.lang!;
    expect(langParam.description).toContain('supports zh, ja, en, ko, de, fr, es, it, ru and pt');
    expect(langParam.description).not.toContain('currently supports zh only');
  });

  it('48 kHz 立体声 WAV 创建音色包与 SoftVoice 情绪参考时自动转 24 kHz 单声道 PCM16', async () => {
    const { w } = readyWorld();
    const raw = stereo48Wav(4);
    const created = await w.invoke('voice', 'softvoiceCreate', [raw.toString('base64'), '小雨', '今天也辛苦啦。', 'xiaoyu']) as {
      softvoice: { voices: Array<{ key: string; valid: boolean; referencePath: string; duration: number }> };
    };
    const pack = created.softvoice.voices.find((v) => v.key.startsWith('xiaoyu-'))!;
    expect(pack.valid).toBe(true);
    const stored = readFileSync(pack.referencePath);
    expect(stored.readUInt16LE(22)).toBe(1);
    expect(stored.readUInt32LE(24)).toBe(24_000);
    expect(stored.readUInt16LE(34)).toBe(16);
    expect(Math.abs(pack.duration - 4)).toBeLessThan(0.05);

    const added = await w.invoke('voices', 'emotionAdd', ['builtin', '开心', raw.toString('base64'), '今天真开心！']) as {
      emotions: Array<{ audio: string }>;
    };
    const emo = added.emotions[0]!;
    const emoSaved = readFileSync(emo.audio);
    expect(emoSaved.readUInt16LE(22)).toBe(1);
    expect(emoSaved.readUInt32LE(24)).toBe(24_000);
    expect(emoSaved.readUInt16LE(34)).toBe(16);
  });

  it('运行中基础音色热切换不重启 worker，失败保留旧音色', async () => {
    const { w, cfg, fake } = readyWorld();
    await w.invoke('voice', 'start', []);
    await waitFor(() => fake.startCalls === 1 && w.panelState().softvoice.server.phase === 'ready');
    const priv = w as unknown as { rtfWindows: { softvoice: { add: (s: { chars: number; audioMs: number; synthMs: number; firstMs: number }) => void } } };
    for (let i = 0; i < 3; i++) priv.rtfWindows.softvoice.add({ chars: 10, audioMs: 1000, synthMs: 300, firstMs: 80 });
    expect(w.panelState().stats.samples).toBe(3);
    const pid = fake.st.pid;
    const stopsBefore = fake.stopCalls;
    const created = await w.invoke('voice', 'softvoiceCreate', [voiceWav().toString('base64'), '小雨', '今天也辛苦啦。', 'xiaoyu']) as {
      softvoice: { voices: Array<{ key: string; dir: string }> };
    };
    const pack = created.softvoice.voices.find((v) => v.key.startsWith('xiaoyu-'))!;
    const switched = await w.invoke('voice', 'softvoiceUseVoice', [pack.key]) as {
      softvoice: { activeVoiceKey: string; switching: boolean; lastSwitchError: string | null };
    };
    expect(fake.startCalls).toBe(1);
    expect(fake.stopCalls).toBe(stopsBefore);
    expect(fake.switchCalls).toHaveLength(1);
    expect(fake.switchCalls[0]).toMatchObject({ voiceKey: pack.key, voicePackDir: pack.dir });
    expect(fake.st.pid).toBe(pid);
    expect(cfg.softvoiceVoiceId).toBe(pack.key);
    expect(switched.softvoice).toMatchObject({ activeVoiceKey: pack.key, switching: false, lastSwitchError: null });
    // 换了音色后 RTF/首包统计重新累计，不混入旧音色的样本。
    expect(w.panelState().stats.samples).toBe(0);
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').available);

    const second = await w.invoke('voice', 'softvoiceCreate', [voiceWav().toString('base64'), '小月', '晚上好呀。', 'yue']) as {
      softvoice: { voices: Array<{ key: string }> };
    };
    const key2 = second.softvoice.voices.find((v) => v.key.startsWith('yue-'))!.key;
    fake.failVoiceKeys.add(key2);
    const failed = await w.invoke('voice', 'softvoiceUseVoice', [key2]) as {
      softvoice: { activeVoiceKey: string; switching: boolean; lastSwitchError: string | null };
    };
    expect(fake.startCalls).toBe(1);
    expect(cfg.softvoiceVoiceId).toBe(pack.key);
    expect(failed.softvoice.activeVoiceKey).toBe(pack.key);
    expect(failed.softvoice.lastSwitchError).toContain('保留旧音色');
    expect(failed.softvoice.switching).toBe(false);
    expect(fake.st.voiceKey).toBe(pack.key);

    const back = await w.invoke('voice', 'softvoiceUseVoice', ['builtin']) as {
      softvoice: { activeVoiceKey: string; lastSwitchError: string | null };
    };
    expect(fake.startCalls).toBe(1);
    expect(fake.stopCalls).toBe(stopsBefore);
    expect(fake.switchCalls.at(-1)).toMatchObject({ voiceKey: 'builtin', voicePackDir: '', emotionsManifest: '' });
    expect(cfg.softvoiceVoiceId).toBe('');
    expect(back.softvoice.activeVoiceKey).toBe('builtin');
    expect(back.softvoice.lastSwitchError).toBeNull();
  });

  it('切换失败回退旧音色、配置不变；两者都失败进入 error', async () => {
    const { w, cfg, fake } = readyWorld();
    const b64 = voiceWav().toString('base64');
    const created = await w.invoke('voice', 'softvoiceCreate', [b64, '小雨', '今天也辛苦啦。', 'xiaoyu']) as {
      softvoice: { voices: Array<{ key: string }> };
    };
    const key = created.softvoice.voices[0]!.key;

    // 候选失败、旧音色恢复成功：配置保持旧值，状态可用并给出回退提示。
    fake.failVoiceKeys.add(key);
    const rollback = await w.invoke('voice', 'softvoiceUseVoice', [key]) as {
      softvoice: { lastSwitchError: string | null };
    };
    expect(cfg.softvoiceVoiceId).toBe('');
    expect(fake.spec.at(-1)).toMatchObject({ voiceKey: 'builtin' });
    expect(rollback.softvoice.lastSwitchError).toContain('回退');
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').available);

    // worker 已不可用且重启也失败：配置不变，进入明确 error。
    (w as unknown as { softvoiceRunningSpec: unknown }).softvoiceRunningSpec = null;
    fake.st = { ...fake.st, phase: 'stopped', url: null, pid: null };
    fake.failVoiceKeys.add('builtin');
    const failed = await w.invoke('voice', 'softvoiceUseVoice', [key]) as {
      softvoice: { lastSwitchError: string | null };
    };
    expect(cfg.softvoiceVoiceId).toBe('');
    expect(failed.softvoice.lastSwitchError).toContain('未能恢复');
    expect(w.envPromptVars()['sovits.state']).toContain('切换失败');
  });

  it('切换中拒绝新句与再次切换', async () => {
    const { w, fake } = readyWorld();
    (w as unknown as { softvoiceSwitching: boolean }).softvoiceSwitching = true;
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    const out = await tool.handler({ text: '你好' }, {} as never) as { text: string; failed?: boolean };
    expect(out.failed).toBe(true);
    expect(out.text).toContain('正在切换');
    await expect(w.invoke('voice', 'softvoiceUseVoice', ['builtin'])).rejects.toThrow(/正在切换/);
    expect(fake.synthCalls).toHaveLength(0);
  });

  it('配置目录后若开启 autoStart 会提前拉起常驻 worker（避免首句冷启动）', async () => {
    const root = runtimeDir();
    const { w, fake } = world((cfg) => { cfg.autoStart = true; });
    await w.invoke('voice', 'softvoiceSetDir', [root]);
    await waitFor(() => fake.startCalls === 1 && w.panelState().softvoice.server.phase === 'ready');
    expect(fake.spec[0]).toMatchObject({ dir: root, voiceKey: 'builtin' });
  });

  it('setEngine 接受 softvoice，并停掉其他本机引擎', async () => {
    const { w, cfg, fake } = readyWorld();
    await w.invoke('voice', 'setEngine', ['local', { localBackend: 'torch' }]);
    expect(cfg.localBackend).toBe('torch');
    expect(fake.stopCalls).toBeGreaterThan(0);
    await w.invoke('voice', 'setEngine', ['local', { localBackend: 'softvoice' }]);
    expect(cfg.localBackend).toBe('softvoice');
    expect(w.panelState().localBackend).toBe('softvoice');
  });

  it('配置指纹变化会防抖重载 worker', async () => {
    const { w, cfg, fake } = readyWorld();
    await w.invoke('voice', 'start', []);
    await waitFor(() => fake.startCalls === 1 && w.panelState().softvoice.server.phase === 'ready');
    cfg.softvoiceRefPadFrames = 12;
    w.panelState();
    await waitFor(() => fake.startCalls === 2, 2000);
    expect(fake.spec.at(-1)).toMatchObject({ refPadFrames: 12 });
    expect(w.panelState().softvoice.server.phase).toBe('ready');
  });

  it('下载动作接到 SoftvoiceJob（安装 / 取消 / 重装）', async () => {
    const { w } = readyWorld();
    const calls: string[] = [];
    (w as unknown as { softvoiceJob: unknown }).softvoiceJob = {
      install: async (force?: boolean) => { calls.push(force ? 'reinstall' : 'install'); },
      cancel: () => { calls.push('cancel'); },
      status: () => ({ phase: 'absent', done: 0, total: 0, detail: null }),
      dir: () => join(tmpdir(), 'sf-job'),
      bytes: () => 123,
    };
    await w.invoke('voice', 'softvoiceInstall', []);
    await w.invoke('voice', 'softvoiceCancelInstall', []);
    await w.invoke('voice', 'softvoiceReinstall', []);
    expect(calls).toEqual(['install', 'cancel', 'reinstall']);
  });

  it('SoftVoice 多情绪：添加/手动/自动/逐句传 emotion/清单与指纹/删除清理', async () => {
    const { w, cfg, fake, dataDir } = readyWorld();
    await w.invoke('voice', 'start', []);
    await waitFor(() => fake.startCalls === 1 && w.panelState().softvoice.server.phase === 'ready');
    const b64 = voiceWav(4).toString('base64');
    const added = await w.invoke('voices', 'emotionAdd', ['builtin', '开心', b64, '今天真开心！']) as {
      emotions: Array<{ id: string; name: string; audio: string; text: string; editable: boolean }>;
    };
    expect(added.emotions).toHaveLength(1);
    const emo = added.emotions[0]!;
    expect(emo).toMatchObject({ name: '开心', text: '今天真开心！', editable: true });
    expect(existsSync(emo.audio)).toBe(true);
    const manifestPath = join(dataDir, 'softvoice', 'emotions', 'builtin', 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { emotions: Array<{ id: string; name: string; wav: string }> };
    expect(manifest.emotions[0]).toMatchObject({ id: emo.id, name: '开心', wav: emo.audio });
    const spec = (w as unknown as { softvoiceSpecFor: () => { emotionsManifest?: string | null; emotionsDigest?: string } }).softvoiceSpecFor();
    expect(spec.emotionsManifest).toBe(manifestPath);
    expect(spec.emotionsDigest).toBeTruthy();
    w.panelState();
    await waitFor(() => fake.switchCalls.length === 1, 2000);
    expect(fake.startCalls).toBe(1);
    expect(fake.switchCalls[0]).toMatchObject({ voiceKey: 'builtin', emotionsManifest: manifestPath });

    await w.invoke('voices', 'useEmotion', [emo.id]);
    expect(w.panelState().softvoice.emotion).toBe(emo.id);
    await w.invoke('voices', 'setEmotionAuto', [true]);
    expect(w.panelState().softvoice.emotion).toBe('');
    expect((w as unknown as { emotionAutoNames: () => string[] }).emotionAutoNames()).toEqual(['开心']);

    fake.synthCalls = [];
    await (w as unknown as {
      synthesizeForApi: (job: { text: string; emotion?: string }, signal: AbortSignal) => Promise<unknown>;
    }).synthesizeForApi({ text: '你好。', emotion: '开心' }, new AbortController().signal);
    expect(fake.synthCalls.at(-1)?.emotion).toBe(emo.id);

    await w.invoke('voices', 'emotionRemove', [emo.id]);
    expect(w.panelState().emotions).toHaveLength(0);
    expect(existsSync(emo.audio)).toBe(false);
    expect((JSON.parse(readFileSync(manifestPath, 'utf8')) as { emotions: unknown[] }).emotions).toHaveLength(0);
    await waitFor(() => fake.switchCalls.length >= 2, 2000);
    expect(fake.startCalls).toBe(1);
    expect(fake.switchCalls.at(-1)).toMatchObject({ voiceKey: 'builtin', emotionsManifest: '' });
  });

  it('配置热切换失败后不反复重试同一指纹，配置再次变化才重试', async () => {
    const { w, fake } = readyWorld();
    await w.invoke('voice', 'start', []);
    await waitFor(() => fake.startCalls === 1 && w.panelState().softvoice.server.phase === 'ready');
    fake.failVoiceKeys.add('builtin');
    const b64 = voiceWav(4).toString('base64');
    await w.invoke('voices', 'emotionAdd', ['builtin', '开心', b64, '今天真开心！']);
    w.panelState();
    await waitFor(() => fake.switchCalls.length === 1, 2000);
    expect(w.panelState().softvoice.lastSwitchError).toContain('保留旧音色');
    await new Promise((resolve) => setTimeout(resolve, 700));
    w.panelState();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(fake.switchCalls).toHaveLength(1);
    expect(fake.startCalls).toBe(1);

    // 同一音色直接点「使用此音色」可以手动重试失败的热切换（即使音色 key 没变）。
    fake.failVoiceKeys.delete('builtin');
    const retried = await w.invoke('voice', 'softvoiceUseVoice', ['builtin']) as {
      softvoice: { lastSwitchError: string | null };
    };
    expect(fake.switchCalls).toHaveLength(2);
    expect(retried.softvoice.lastSwitchError).toBeNull();
    expect(fake.startCalls).toBe(1);

    // 配置（情绪清单）再次变化时仍会触发新的热切换。
    await w.invoke('voices', 'emotionAdd', ['builtin', '生气', b64, '今天真生气！']);
    w.panelState();
    await waitFor(() => fake.switchCalls.length === 3, 2000);
    expect(w.panelState().softvoice.lastSwitchError).toBeNull();
    expect(fake.startCalls).toBe(1);
  });

  it('便携运行时会拒绝 SoftVoice 情绪参考', async () => {
    const { w, cfg } = world((c) => { c.softvoiceDir = runtimeDir({ speechOnly: true }); });
    await expect(w.invoke('voices', 'emotionAdd', ['builtin', '开心', voiceWav(4).toString('base64'), '今天真开心！']))
      .rejects.toThrow(/便携运行时/);
    cfg.softvoiceDir = runtimeDir();
  });
});
