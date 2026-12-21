import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { stateWords } from '../src/i18n.ts';
import { parseWavHeader } from '../src/synth.ts';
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
  synthCalls: Array<{ text: string; setting: string }>;
  synthChunks: Buffer[];
  synthErrors: Array<Error | null>;
  synthRetried: boolean;
  state(): FakeSoftvoiceState;
  snapshot(): FakeSoftvoiceState & { health: null; tail: string[] };
  output(): string[];
  start(spec: Record<string, unknown>): Promise<void>;
  stop(): Promise<void>;
  reload(spec: Record<string, unknown>): Promise<void>;
  synthesize(text: string, setting: string, signal?: AbortSignal): AsyncGenerator<{ sampleRate: number; pcm: Buffer; retried?: boolean }>;
  fails?: boolean;
  readyState?: Partial<FakeSoftvoiceState>;
  stateValue?: FakeSoftvoiceState['phase'];
}

function makeFake(): FakeSoftvoice {
  const fake: FakeSoftvoice = {
    spec: [], startCalls: 0, stopCalls: 0, synthCalls: [], synthChunks: [Buffer.from([0x01, 0x00, 0x02, 0x00])],
    synthErrors: [], synthRetried: false,
    st: { phase: 'stopped', url: null, pid: null, detail: null, startMs: null, voiceKey: 'builtin', voiceName: null, frames: null },
    state() { return { ...fake.st }; },
    snapshot() { return { ...fake.st, health: null, tail: [] }; },
    output() { return []; },
    async start(spec) {
      fake.startCalls++;
      fake.spec.push(spec);
      fake.st = {
        phase: 'ready', url: 'http://127.0.0.1:9999', pid: 123, detail: null, startMs: 10,
        voiceKey: String(spec.voiceKey ?? 'builtin'), voiceName: 'soft-child-design-2', frames: 55,
        ...(fake.readyState ?? {}),
      };
    },
    async stop() {
      fake.stopCalls++;
      fake.st = { ...fake.st, phase: 'stopped', url: null, pid: null };
    },
    async reload() {},
    async *synthesize(text, setting, signal) {
      fake.synthCalls.push({ text, setting });
      const err = fake.synthErrors[fake.synthCalls.length - 1] ?? null;
      if (err) throw err;
      for (const pcm of fake.synthChunks) {
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        yield fake.synthRetried ? { sampleRate: 24_000, pcm, retried: true } : { sampleRate: 24_000, pcm };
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
  it('未配置运行时是未安装；精简运行时给明确错误；完整运行时是已停止', () => {
    const { w, cfg } = world();
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').notInstalled);

    cfg.softvoiceDir = runtimeDir({ speechOnly: true });
    expect(w.envPromptVars()['sovits.state']).toContain('精简');

    cfg.softvoiceDir = runtimeDir();
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').stopped);
  });

  it('启动/停止走 SoftvoiceServer，spec 带上目录、音色与 P1 低延迟参数', async () => {
    const root = runtimeDir();
    const { w, fake } = world((cfg) => { cfg.softvoiceDir = root; });
    expect(w.panelState().softvoice.dir).toBe(root);
    expect(w.panelState().softvoice.platformSupported).toBe(process.platform === 'win32');

    await w.invoke('voice', 'start', []);
    await waitFor(() => fake.startCalls === 1 && w.panelState().softvoice.server.phase === 'ready');
    expect(fake.spec[0]).toMatchObject({
      dir: root,
      voiceKey: 'builtin',
      voicePackDir: null,
      refPadFrames: 0,
      flashAttention: false,
      cache: false,
      gateMode: 'fast',
    });
    expect(w.envPromptVars()['sovits.state']).toBe(stateWords('zh').available);
    expect(w.webUi('zh').lamps?.[0]?.state).toBe('online');

    await w.invoke('voice', 'stop', []);
    expect(fake.stopCalls).toBeGreaterThan(0);
    expect(w.panelState().softvoice.server.phase).toBe('stopped');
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

  it('P1 非中文语言提前拒绝：speak 与 HTTP 都不调用 worker', async () => {
    const { w, fake } = readyWorld();
    const tool = w.tools().find((t) => t.name === 'sovits_speak')!;
    const out = await tool.handler({ text: 'hello', lang: 'en' }, {} as never) as { text: string; failed?: boolean };
    expect(out.failed).toBe(true);
    expect(out.text).toContain('仅支持中文');
    await expect((w as unknown as {
      synthesizeForApi: (job: { text: string; lang: 'en' }, signal: AbortSignal) => Promise<unknown>;
    }).synthesizeForApi({ text: 'hello', lang: 'en' }, new AbortController().signal)).rejects.toThrow(/仅支持中文/);
    expect(fake.synthCalls).toHaveLength(0);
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
  });
});
