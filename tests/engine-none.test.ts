import { mkdtempSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { panelText, stateWords } from '../src/i18n.ts';
import { GptSovitsWorld } from '../src/world.ts';

type Engine = '' | 'none' | 'local' | 'cloud';

function harness(engine: Engine): {
  world: GptSovitsWorld;
  cfg: GptSovitsConfigSection;
  patches: Record<string, unknown>[];
  stateZh: () => string;
  stateEn: () => string;
} {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.ttsEngine = engine;
  cfg.promptLanguage = 'zh';
  cfg.autoStart = false;
  cfg.textLang = 'zh';
  cfg.playLocally = true;
  const patches: Record<string, unknown>[] = [];
  const world = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: mkdtempSync(join(tmpdir(), 'gsv-none-')),
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
    modelsRoot: () => join(tmpdir(), 'gsv-models'),
    persist: (patch) => {
      patches.push(patch as Record<string, unknown>);
      Object.assign(cfg, patch);
    },
    secret: () => '',
  });
  (world as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  (world as unknown as { player: unknown }).player = {
    write: async () => {}, flush: () => {}, cut: () => {}, close: () => {},
  };
  return {
    world,
    cfg,
    patches,
    stateZh: () => world.envPromptVars()['sovits.state']!,
    stateEn: () => (world as unknown as { stateFor: (w: ReturnType<typeof stateWords>) => string }).stateFor(stateWords('en')),
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe('语音引擎「不启用」', () => {
  it('默认值仍是空串并按本地走，老配置行为不变', async () => {
    expect(GPT_SOVITS_DEFAULTS.ttsEngine).toBe('');
    const { world, stateZh, stateEn } = harness('');
    expect(world.panelState().engine).toBeNull();
    expect(stateZh()).not.toBe(stateWords('zh').disabled);
    expect(stateEn()).not.toBe(stateWords('en').disabled);

    // 空串的老配置仍能照常本地合成。
    const w = world as unknown as {
      url: () => string | null;
      voice: () => { audio: string; text: string };
      synthStream: () => AsyncGenerator<{ sampleRate: number; pcm: Buffer }>;
    };
    w.url = () => 'http://127.0.0.1:9';
    w.voice = () => ({ audio: 'ref.wav', text: 'ref' });
    w.synthStream = async function* () {
      await new Promise((r) => setTimeout(r, 2));
      yield { sampleRate: 24_000, pcm: Buffer.alloc(2400) };
    };
    const out = await world.invoke('voice', 'test', ['你好呀']) as { text: string };
    expect(out.text).toContain('Said');
  });

  it('显式 none：提示词与 HTTP /health 都显示未启用，不是已停止或未安装', async () => {
    const { world, cfg, stateZh, stateEn } = harness('none');
    expect(world.panelState().engine).toBe('none');
    expect(stateZh()).toBe(stateWords('zh').disabled);
    expect(stateEn()).toBe(stateWords('en').disabled);
    expect(stateZh()).not.toMatch(/已停止|未安装/);
    expect(stateEn()).not.toMatch(/stopped|not installed/);

    // 本地资源齐全也仍然是「未启用」，不会变成已停止/已安装。
    (world as unknown as { runtime: unknown }).runtime = {
      dir: () => join(tmpdir(), 'gsv-rt', 'gpt-sovits', 'test', 'cpu'),
      status: () => ({ phase: 'ready', done: 0, total: 0, detail: null, startMs: null }),
    };
    (world as unknown as { weights: unknown }).weights = { baseReady: () => true };
    expect(stateZh()).toBe(stateWords('zh').disabled);

    cfg.httpApi = true;
    cfg.httpPort = await freePort();
    await (world as unknown as { startHttpApi: () => Promise<void> }).startHttpApi();
    try {
      const res = await fetch(`http://127.0.0.1:${cfg.httpPort}/health`);
      const body = await res.json() as { ready: boolean; state: string };
      expect(body.ready).toBe(false);
      expect(body.state).toBe(stateWords('en').disabled);
      expect(body.state).not.toMatch(/stopped|not installed/);
    } finally {
      const api = (world as unknown as { httpTts: { close: () => Promise<void> } | null }).httpTts;
      await api?.close();
    }
  });

  it('speak 直接按不可用处理：不启动本地服务，也不发云端请求', async () => {
    const { world, cfg } = harness('none');
    cfg.cloudBaseUrl = 'https://api.openai.com/v1';
    cfg.cloudModel = 'tts-1';
    cfg.cloudVoiceId = 'alloy';
    await world.invoke('voice', 'saveCloudKey', ['sk-test-123456']);

    let serverStarts = 0;
    let cloudCalls = 0;
    let streamCalls = 0;
    const w = world as unknown as {
      startServer: () => Promise<void>;
      synthCloudLine: () => Promise<never>;
      synthStream: () => AsyncGenerator<never>;
      apiReady: () => boolean;
    };
    w.startServer = async () => { serverStarts++; };
    w.synthCloudLine = async () => { cloudCalls++; throw new Error('不应调用云端'); };
    w.synthStream = async function* () { streamCalls++; };
    (w as unknown as { url: () => string | null }).url = () => 'http://127.0.0.1:9';
    (w as unknown as { voice: () => { audio: string; text: string } }).voice = () => ({ audio: 'ref.wav', text: 'ref' });

    const out = await world.invoke('voice', 'test', ['你好呀']) as { text: string; failed?: boolean };
    expect(out.failed).toBe(true);
    expect(out.text).toContain('Voice unavailable');
    expect(out.text).toContain(stateWords('en').disabled);
    expect(serverStarts).toBe(0);
    expect(cloudCalls).toBe(0);
    expect(streamCalls).toBe(0);
    expect(w.apiReady()).toBe(false);
    await expect(
      (world as unknown as { synthesizeForApi: (j: { text: string }, s: AbortSignal) => Promise<unknown> })
        .synthesizeForApi({ text: '你好呀' }, new AbortController().signal),
    ).rejects.toThrow(/voice unavailable/i);
    expect((world as unknown as { rtfWindows: { torch: { summary: () => unknown } } }).rtfWindows.torch.summary()).toBeNull();
  });

  it('切到 none：不重置本地后端选择，停掉两个本机服务，也不会自动拉起', async () => {
    const { world, cfg, patches } = harness('local');
    cfg.localBackend = 'gsv-cpp';
    cfg.autoStart = true;
    const stops: string[] = [];
    let starts = 0;
    let restarts = 0;
    (world as unknown as { server: unknown }).server = {
      stop: async () => { stops.push('torch'); },
      state: () => ({ phase: 'stopped', url: null, pid: null, detail: null, startMs: null, external: false }),
      output: () => [],
    };
    (world as unknown as { gsv: unknown }).gsv = {
      stop: async () => { stops.push('gsv'); },
      state: () => ({ phase: 'stopped', url: null, pid: null, detail: null, startMs: null, external: false }),
    };
    const w = world as unknown as {
      startServer: () => Promise<void>;
      restartServer: () => Promise<void>;
    };
    w.startServer = async () => { starts++; };
    w.restartServer = async () => { restarts++; };

    const state = await world.invoke('voice', 'setEngine', ['none']) as { engine: string | null };
    await Promise.resolve();
    expect(state.engine).toBe('none');
    expect(cfg.ttsEngine).toBe('none');
    expect(cfg.localBackend).toBe('gsv-cpp');
    expect(patches).toContainEqual({ ttsEngine: 'none' });
    expect(stops).toEqual(['torch', 'gsv']);
    expect(starts).toBe(0);

    // 不启用后，即使被手动调用 start / restart 也不会拉起本地服务。
    await world.invoke('voice', 'start', []);
    await world.invoke('voice', 'restart', []);
    await world.invoke('voice', 'install', []);
    expect(starts).toBe(0);
    expect(restarts).toBe(0);
  });

  it('中英文案都有不启用选项与说明', () => {
    for (const lang of ['zh', 'en'] as const) {
      const t = panelText(lang);
      expect(t.engineNone.length).toBeGreaterThan(0);
      expect(t.engineDisabled.length).toBeGreaterThan(0);
      expect(t.engineDisabledVoices.length).toBeGreaterThan(0);
    }
    expect(panelText('zh').engineNone).toContain('不启用');
    expect(panelText('en').engineNone).toMatch(/Disabled/i);
  });
});
