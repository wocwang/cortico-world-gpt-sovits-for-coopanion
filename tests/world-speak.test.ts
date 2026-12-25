import { mkdtempSync } from 'node:fs';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { wavBytes } from '../src/wav.ts';
import { GptSovitsWorld, speechFingerprint } from '../src/world.ts';

type SynthCloud = typeof import('../src/cloud.ts')['synthCloud'];

const mock = vi.hoisted(() => ({ synth: null as SynthCloud | null }));

vi.mock('../src/cloud.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/cloud.ts')>();
  return {
    ...real,
    synthCloud: (text: string, opts: Parameters<SynthCloud>[1], signal?: AbortSignal) => {
      if (!mock.synth) throw new Error('synthCloud mock 未设置');
      return mock.synth(text, opts, signal);
    },
  };
});

const AUDIO = (() => {
  const pcm = Buffer.alloc(2400);
  return { sampleRate: 24_000, pcm, wav: wavBytes(pcm, 24_000), ms: 50 };
})();

function world(engine: 'cloud' | 'local'): { world: GptSovitsWorld; cfg: GptSovitsConfigSection } {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.ttsEngine = engine;
  cfg.playLocally = true;
  cfg.textLang = 'zh';
  cfg.shareAudio = false;
  cfg.saveAudio = false;
  const w = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: mkdtempSync(join(tmpdir(), 'gsv-speak-')),
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
    modelsRoot: () => join(tmpdir(), 'gsv-models'),
    persist: (patch) => { Object.assign(cfg, patch); },
    secret: () => '',
  });
  (w as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  (w as unknown as { player: unknown }).player = {
    write: async () => {},
    flush: () => {},
    cut: () => {},
  };
  return { world: w, cfg };
}

async function cloudWorld(): Promise<{ world: GptSovitsWorld; cfg: GptSovitsConfigSection }> {
  const h = world('cloud');
  h.cfg.cloudBaseUrl = 'https://api.openai.com/v1';
  h.cfg.cloudModel = 'tts-1';
  h.cfg.cloudVoiceId = 'alloy';
  h.cfg.cloudTimeoutMs = 60_000;
  await h.world.invoke('voice', 'saveCloudKey', ['sk-test-123456']);
  return h;
}

const within = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`超时 ${ms} ms`)), ms))]);

afterEach(() => {
  mock.synth = null;
  vi.useRealTimers();
});

describe('Breeze 云端表演指令', () => {
  it('面板默认指令随请求发送，sovits_speak 的 instruction 可逐句覆盖，留空回退面板默认', async () => {
    const { world: w, cfg } = await cloudWorld();
    cfg.cloudProvider = 'breeze';
    cfg.cloudBaseUrl = 'https://api.breeze.blue/v1';
    cfg.cloudVoiceId = 'voc_1';
    cfg.cloudInstructions = 'panel default';
    const seen: Array<string | undefined> = [];
    mock.synth = async (_text, opts) => {
      seen.push(opts.instructions);
      return AUDIO;
    };
    const speak = w.tools().find((tool) => tool.name === 'sovits_speak')!;
    await within(speak.handler({ text: '第一句' }, {} as ToolCallContext) as Promise<unknown>, 1000);
    await within(speak.handler({ text: '第二句', instruction: '  override  ' }, {} as ToolCallContext) as Promise<unknown>, 1000);
    await within(speak.handler({ text: '第三句', instruction: '   ' }, {} as ToolCallContext) as Promise<unknown>, 1000);
    expect(seen).toEqual(['panel default', 'override', 'panel default']);
  });

  it('工具描述只在云端 Breeze 生效时提示 instruction 参数', async () => {
    const { world: w, cfg } = await cloudWorld();
    const speak = () => w.tools().find((tool) => tool.name === 'sovits_speak')!.description ?? '';
    expect(speak()).not.toContain('you may pass instruction');
    cfg.cloudProvider = 'breeze';
    cfg.cloudBaseUrl = 'https://api.breeze.blue/v1';
    expect(speak()).toContain('you may pass instruction');
  });

  it('setCloudField 保存 cloudInstructions 并回显到面板状态', async () => {
    const { world: w, cfg } = await cloudWorld();
    const state = await w.invoke('voice', 'setCloudField', ['cloudInstructions', '  softly  ']) as { cloud: { instructions: string } };
    expect(cfg.cloudInstructions).toBe('softly');
    expect(state.cloud.instructions).toBe('softly');
  });
});

describe('sovits_speak 何时返回', () => {
  it('云端：音频回来后先回执，再写声卡；不让整段写入拖住气泡', async () => {
    const { world: w } = await cloudWorld();
    let releaseSynth!: (v: typeof AUDIO) => void;
    mock.synth = () => new Promise((resolve) => { releaseSynth = resolve; });
    let releaseWrite!: () => void;
    let writeStarted = false;
    (w as unknown as { player: unknown }).player = {
      write: () => {
        writeStarted = true;
        return new Promise<void>((resolve) => { releaseWrite = resolve; });
      },
      flush: () => {},
      cut: () => {},
    };
    let settled = false;
    const p = w.invoke('voice', 'test', ['你好']).then((r) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    releaseSynth(AUDIO);
    const out = await within(p, 1000) as { text: string };
    expect(out.text).toContain('Said');
    // 回执已经返回，但 player.write 还没完成，证明 onFirst 在整段写入之前。
    expect(writeStarted).toBe(true);
    releaseWrite();
    await new Promise((r) => setTimeout(r, 20));
  });

  it('云端 shareAudio：仍等整段写完才回执，附件句柄不变', async () => {
    const { world: w, cfg } = await cloudWorld();
    cfg.shareAudio = true;
    mock.synth = async () => AUDIO;
    let releaseWrite!: () => void;
    (w as unknown as { player: unknown }).player = {
      write: () => new Promise<void>((resolve) => { releaseWrite = resolve; }),
      flush: () => {},
      cut: () => {},
    };
    let settled = false;
    const p = (w.tools().find((tool) => tool.name === 'sovits_speak')!.handler(
      { text: '你好' },
      {} as unknown as ToolCallContext,
    ) as Promise<{ text: string; blobs?: Array<{ bytes: Buffer; mime: string }> }>).then((r) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    releaseWrite();
    const out = await within(p, 1000) as { text: string; blobs?: Array<{ bytes: Buffer; mime: string }> };
    expect(out.text).toContain('Said');
    expect(out.blobs?.[0]?.mime).toBe('audio/wav');
    expect(out.blobs?.[0]?.bytes.length).toBe(AUDIO.wav.length);
  });

  it('云端：合成失败立刻返回，错误仍留在状态里', async () => {
    const { world: w } = await cloudWorld();
    mock.synth = async () => { throw new Error('云端炸了-42'); };
    const out = await within(w.invoke('voice', 'test', ['你好']), 1000) as { text: string };
    expect(out.text).toContain('Said');
    const state = await w.invoke('voice', 'state', []) as { lastError: string | null };
    expect(state.lastError).toContain('云端炸了-42');
  });

  it('云端：合成的超时/取消会让等待结束，不会卡死工具', async () => {
    const { world: w } = await cloudWorld();
    mock.synth = (_text, _opts, signal) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    const p = w.invoke('voice', 'test', ['你好']);
    await new Promise((r) => setTimeout(r, 20));
    await w.invoke('voice', 'hush', []);
    await expect(within(p, 1000)).resolves.toBeTruthy();
  });

  it('云端：hush 打断的等待即使合成端不响应 abort 也会结束', async () => {
    const { world: w } = await cloudWorld();
    mock.synth = () => new Promise(() => {});
    const p = w.invoke('voice', 'test', ['你好']);
    await new Promise((r) => setTimeout(r, 20));
    await w.invoke('voice', 'hush', []);
    await expect(within(p, 1000)).resolves.toBeTruthy();
  });

  it('本地纯外放：等这一句真正开始出声才回执（气泡跟声音对齐）', async () => {
    const { world: w } = world('local');
    const queued: Array<{ started: () => void }> = [];
    (w as unknown as { pump: () => void }).pump = () => {
      const item = (w as unknown as { queue: Array<{ started: () => void }> }).queue.shift();
      if (item) queued.push(item);
    };
    (w as unknown as { url: () => string }).url = () => 'http://127.0.0.1:9';
    (w as unknown as { voice: () => { audio: string; text: string } }).voice = () => ({ audio: 'ref.wav', text: '参考' });
    let settled = false;
    const p = w.invoke('voice', 'test', ['你好']).then((r) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(queued).toHaveLength(1);
    queued[0]!.started();
    const out = await within(p, 500) as { text: string };
    expect(out.text).toContain('Said');
  });

  it('shareAudio：等首声后仍等整句 PCM 才回执，并带上音频句柄', async () => {
    const { world: w, cfg } = world('local');
    cfg.shareAudio = true;
    (w as unknown as { pump: () => void }).pump = () => {};
    (w as unknown as { url: () => string }).url = () => 'http://127.0.0.1:9';
    (w as unknown as { voice: () => { audio: string; text: string } }).voice = () => ({ audio: 'ref.wav', text: '参考' });
    let settled = false;
    const p = (w.tools().find((tool) => tool.name === 'sovits_speak')!.handler(
      { text: '你好' },
      {} as unknown as ToolCallContext,
    ) as Promise<{ text: string; blobs?: Array<{ bytes: Buffer; mime: string }> }>).then((r) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    const item = (w as unknown as { queue: Array<{ started: () => void; finish?: (wav: Buffer) => void }> }).queue[0];
    item?.started();
    item?.finish?.(AUDIO.wav);
    const out = await within(p, 1000) as { text: string; blobs?: Array<{ bytes: Buffer; mime: string }> };
    expect(out.text).toContain('Said');
    expect(out.blobs?.[0]?.mime).toBe('audio/wav');
    expect(out.blobs?.[0]?.bytes.length).toBe(AUDIO.wav.length);
  });

  it('silent：仍等整句 PCM 才回执，并带上音频句柄', async () => {
    const { world: w } = world('local');
    (w as unknown as { pump: () => void }).pump = () => {};
    (w as unknown as { url: () => string }).url = () => 'http://127.0.0.1:9';
    (w as unknown as { voice: () => { audio: string; text: string } }).voice = () => ({ audio: 'ref.wav', text: '参考' });
    let settled = false;
    const p = (w.tools().find((tool) => tool.name === 'sovits_speak')!.handler(
      { text: '你好', silent: true },
      {} as unknown as ToolCallContext,
    ) as Promise<{ text: string; blobs?: Array<{ bytes: Buffer; mime: string }> }>).then((r) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    const item = (w as unknown as { queue: Array<{ finish?: (wav: Buffer) => void }> }).queue[0];
    item?.finish?.(AUDIO.wav);
    const out = await within(p, 1000) as { text: string; blobs?: Array<{ bytes: Buffer; mime: string }> };
    expect(out.blobs?.[0]?.mime).toBe('audio/wav');
    expect(out.blobs?.[0]?.bytes.length).toBe(AUDIO.wav.length);
  });
});

describe('首声与气泡对齐', () => {
  it('本地：播放器里还排着上一句时，按剩余时长推迟首声回调', async () => {
    const { world: w } = world('local');
    const startedAt: number[] = [];
    const ww = w as unknown as {
      player: unknown;
      synthStream: () => AsyncGenerator<{ sampleRate: number; pcm: Buffer }>;
      playLine: (
        url: string, voice: { audio: string; text: string }, spoken: string, signal: AbortSignal,
        onFirst: () => void, silent: boolean, deliver: boolean, text?: string, bubbleFrom?: number,
        retried?: boolean, textLang?: string, onQueued?: () => void,
      ) => Promise<{ first: number; wav: Buffer | null }>;
    };
    ww.player = {
      usesSystemPlayer: false,
      write: async () => 160,
      flush: () => 0,
      cut: () => {},
    };
    ww.synthStream = async function* () {
      yield { sampleRate: 24_000, pcm: Buffer.alloc(4800) };
    };
    let queued = 0;
    const t0 = Date.now();
    const played = await ww.playLine(
      'http://127.0.0.1:9', { audio: 'ref.wav', text: '参考' }, '你好', new AbortController().signal,
      () => { startedAt.push(Date.now() - t0); }, false, false, '你好', 0, false, 'zh', () => { queued += 1; },
    );
    await within(new Promise<void>((resolve) => { setTimeout(resolve, 300); }), 500);
    expect(queued).toBe(1);
    expect(startedAt).toHaveLength(1);
    expect(startedAt[0]!).toBeGreaterThanOrEqual(120);
    expect(played.first).toBeGreaterThanOrEqual(t0 + 120);
  });

  it('本地：hush 会立刻放行还在等上一句播完的首声等待', async () => {
    const { world: w } = world('local');
    const ww = w as unknown as {
      player: unknown;
      synthStream: () => AsyncGenerator<{ sampleRate: number; pcm: Buffer }>;
      playLine: (
        url: string, voice: { audio: string; text: string }, spoken: string, signal: AbortSignal,
        onFirst: () => void, silent: boolean, deliver: boolean, text?: string, bubbleFrom?: number,
        retried?: boolean, textLang?: string, onQueued?: () => void,
      ) => Promise<{ first: number; wav: Buffer | null }>;
      hush: () => void;
    };
    ww.player = {
      usesSystemPlayer: false,
      write: async () => 5000,
      flush: () => 0,
      cut: () => {},
    };
    ww.synthStream = async function* () {
      yield { sampleRate: 24_000, pcm: Buffer.alloc(4800) };
    };
    let firstAt = 0;
    const t0 = Date.now();
    await ww.playLine(
      'http://127.0.0.1:9', { audio: 'ref.wav', text: '参考' }, '你好', new AbortController().signal,
      () => { firstAt = Date.now() - t0; }, false, false, '你好', 0, false, 'zh', () => {},
    );
    ww.hush();
    expect(firstAt).toBeGreaterThanOrEqual(0);
    expect(firstAt).toBeLessThan(200);
  });

  it('云端：播放器里还排着上一句时，按剩余时长推迟首声回调', async () => {
    const { world: w } = await cloudWorld();
    mock.synth = async () => AUDIO;
    let queued = 0;
    (w as unknown as { player: unknown }).player = {
      usesSystemPlayer: false,
      queuedMs: () => 150,
      write: async () => { queued += 1; return 0; },
      flush: () => 0,
      cut: () => {},
    };
    const t0 = Date.now();
    let settled = false;
    const p = w.invoke('voice', 'test', ['你好']).then((r) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 40));
    expect(settled).toBe(false);
    await within(p, 1000);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(120);
    expect(queued).toBe(1);
  });

  it('系统播放器模式：整句落盘 flush 入队后才触发首声', async () => {
    const { world: w } = world('local');
    const order: string[] = [];
    const ww = w as unknown as {
      player: unknown;
      synthStream: () => AsyncGenerator<{ sampleRate: number; pcm: Buffer }>;
      playLine: (
        url: string, voice: { audio: string; text: string }, spoken: string, signal: AbortSignal,
        onFirst: () => void, silent: boolean, deliver: boolean, text?: string, bubbleFrom?: number,
        retried?: boolean, textLang?: string, onQueued?: () => void,
      ) => Promise<{ first: number; wav: Buffer | null }>;
    };
    ww.player = {
      usesSystemPlayer: true,
      write: async () => { order.push('write'); return 0; },
      flush: () => { order.push('flush'); return 0; },
      cut: () => {},
    };
    ww.synthStream = async function* () {
      yield { sampleRate: 24_000, pcm: Buffer.alloc(4800) };
      await new Promise((r) => setTimeout(r, 20));
      yield { sampleRate: 24_000, pcm: Buffer.alloc(4800) };
    };
    const played = await ww.playLine(
      'http://127.0.0.1:9', { audio: 'ref.wav', text: '参考' }, '你好', new AbortController().signal,
      () => { order.push('first'); }, false, false, '你好', 0, false, 'zh', () => { order.push('queued'); },
    );
    expect(order.filter((item) => item === 'flush')).toHaveLength(1);
    expect(order.indexOf('flush')).toBeLessThan(order.indexOf('first'));
    expect(order.indexOf('queued')).toBeLessThan(order.indexOf('first'));
    expect(played.first).toBeGreaterThan(0);
  });
});

describe('合成日志指纹', () => {
  it('给出字数、前 40 字与 8 位哈希，同一句哈希相同', () => {
    const f = speechFingerprint('今天也辛苦啦。');
    expect(f.chars).toBe(7);
    expect(f.head).toBe('今天也辛苦啦。');
    expect(f.hash).toMatch(/^[0-9a-f]{8}$/);
    expect(speechFingerprint('今天也辛苦啦。').hash).toBe(f.hash);
    expect(speechFingerprint('晚安。').hash).not.toBe(f.hash);
  });

  it('head 最多 40 字，chars 按字符数算', () => {
    const f = speechFingerprint('字'.repeat(50));
    expect(f.chars).toBe(50);
    expect([...f.head].length).toBe(40);
  });
});

describe('只有标记的台词', () => {
  it('不合成、返回空文本说明，并记下原文开头', async () => {
    const { world: w } = world('local');
    const warns: Array<{ msg: string; meta?: unknown }> = [];
    (w as unknown as { log: unknown }).log = { warn: (msg: string, meta?: unknown) => warns.push({ msg, meta }), info: () => {} };
    const out = await w.tools().find((tool) => tool.name === 'sovits_speak')!.handler(
      { text: '<｜DSML｜ parameter name="text" string="true">' },
      {} as unknown as ToolCallContext,
    ) as { text: string };
    expect(out.text).toContain('only markup');
    expect(warns[0]?.msg).toContain('只有标记');
    expect((warns[0]?.meta as { head?: string }).head).toContain('DSML');
  });
});

describe('本地服务按需拉起', () => {
  function localWorld(): { w: GptSovitsWorld; state: { ready: boolean; starts: number } } {
    const { world: w } = world('local');
    const state = { ready: false, starts: 0 };
    (w as unknown as { voice: () => { audio: string; text: string } }).voice = () => ({ audio: 'ref.wav', text: '参考' });
    (w as unknown as { canStart: () => boolean }).canStart = () => true;
    (w as unknown as { url: () => string | null }).url = () => (state.ready ? 'http://127.0.0.1:9' : null);
    (w as unknown as { startServer: () => Promise<void> }).startServer = () => {
      state.starts += 1;
      state.ready = true;
      return Promise.resolve();
    };
    // 队列里的句子直接“合成完”：silent 会等 finish，不能让它等 45 秒。
    (w as unknown as { pump: () => void }).pump = () => {
      const item = (w as unknown as { queue: Array<{ started: () => void; finish?: (wav: Buffer) => void }> }).queue.shift();
      item?.started();
      item?.finish?.(AUDIO.wav);
    };
    return { w, state };
  }

  const speak = (w: GptSovitsWorld): Promise<{ text: string; failed?: boolean }> =>
    w.tools().find((tool) => tool.name === 'sovits_speak')!.handler(
      { text: '你好', silent: true },
      {} as unknown as ToolCallContext,
    ) as Promise<{ text: string; failed?: boolean }>;

  it('引擎没起但可启动：先拉起再合成', async () => {
    const { w, state } = localWorld();
    const out = await within(speak(w), 1000);
    expect(state.starts).toBe(1);
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('Said');
  });

  it('手动停止后：桌宠调用不覆盖，并说明原因', async () => {
    const { w, state } = localWorld();
    (w as unknown as { serviceHeld: boolean }).serviceHeld = true;
    const out = await within(speak(w), 1000);
    expect(state.starts).toBe(0);
    expect(out.failed).toBe(true);
    expect(out.text).toContain('stopped manually');
  });
});
