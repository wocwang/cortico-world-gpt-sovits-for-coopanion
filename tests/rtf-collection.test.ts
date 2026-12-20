import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { RTF_MIN_LINES } from '../src/rtf-stats.ts';
import { GptSovitsWorld } from '../src/world.ts';

const PCM_24K_50MS = Buffer.alloc(2400);

function harness(mutate: (cfg: GptSovitsConfigSection) => void = () => {}): {
  world: GptSovitsWorld;
  cfg: GptSovitsConfigSection;
  samples: () => number;
  ready: () => boolean;
} {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.ttsEngine = 'local';
  cfg.playLocally = true;
  cfg.textLang = 'zh';
  cfg.autoStart = false;
  cfg.serverUrl = 'http://127.0.0.1:9';
  cfg.shareAudio = false;
  cfg.saveAudio = false;
  mutate(cfg);
  const world = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: mkdtempSync(join(tmpdir(), 'gsv-rtf-')),
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
    modelsRoot: () => join(tmpdir(), 'gsv-models'),
    persist: (patch) => { Object.assign(cfg, patch); },
    secret: () => '',
  });
  (world as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  (world as unknown as { player: unknown }).player = {
    write: async () => {}, flush: () => {}, cut: () => {}, close: () => {},
  };
  const w = world as unknown as {
    url: () => string | null;
    voice: () => { audio: string; text: string };
    synthStream: () => AsyncGenerator<{ sampleRate: number; pcm: Buffer }>;
    rtfWindows: { torch: { summary: () => { samples: number; ready: boolean } | null } };
  };
  w.url = () => 'http://127.0.0.1:9';
  w.voice = () => ({ audio: 'ref.wav', text: 'ref' });
  w.synthStream = async function* () {
    await new Promise((r) => setTimeout(r, 2));
    yield { sampleRate: 24_000, pcm: PCM_24K_50MS };
    await new Promise((r) => setTimeout(r, 2));
    yield { sampleRate: 24_000, pcm: PCM_24K_50MS };
  };
  return {
    world,
    cfg,
    samples: () => w.rtfWindows.torch.summary()?.samples ?? 0,
    ready: () => w.rtfWindows.torch.summary()?.ready ?? false,
  };
}

async function waitFor(check: () => boolean, ms = 1000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('本地实测样本收集', () => {
  it('冷启动首句排除，后续每句都计入，凑满 3 句后给出实测推荐', async () => {
    const { world, samples, ready } = harness();
    expect(world.panelState().recommend.collecting).toBe(true);

    for (let i = 1; i <= 4; i++) {
      await world.invoke('voice', 'test', ['你好呀']);
      if (i === 1) {
        await waitFor(() => (world as unknown as { statsColdStart: boolean }).statsColdStart === false);
        expect(samples()).toBe(0);
      } else {
        await waitFor(() => samples() === Math.min(i - 1, RTF_MIN_LINES));
        if (i < 4) expect(samples()).toBe(i - 1);
      }
    }
    expect(samples()).toBe(RTF_MIN_LINES);
    expect(ready()).toBe(true);
    const recommend = world.panelState().recommend;
    expect(recommend.source).toBe('measured');
    expect(recommend.collecting).toBe(false);
    expect(recommend.rtf).not.toBeNull();
  });

  it('只走 silent / 交付句（QQ 语音、关闭外放）也能收集，不再永远 0 句', async () => {
    const { world, samples, ready } = harness((cfg) => {
      cfg.playLocally = false;
      cfg.shareAudio = true;
    });
    for (let i = 0; i < 4; i++) {
      await world.invoke('voice', 'test', ['你好呀']);
      await new Promise((r) => setTimeout(r, 10));
    }
    await waitFor(() => ready());
    expect(samples()).toBe(RTF_MIN_LINES);
    expect(world.panelState().recommend.source).toBe('measured');
  });

  it('本机 HTTP 语音接口（QQ 等渠道）的本地合成也计入样本', async () => {
    const { world, samples, ready } = harness();
    const call = () => (world as unknown as {
      synthesizeForApi: (job: { text: string }, signal: AbortSignal) => Promise<{ wav: Buffer }>;
    }).synthesizeForApi({ text: '你好呀' }, new AbortController().signal);

    const first = await call();
    expect(first.wav.length).toBeGreaterThan(44);
    expect(samples()).toBe(0); // 首句仍是冷启动
    await call();
    await call();
    await call();
    expect(samples()).toBe(RTF_MIN_LINES);
    expect(ready()).toBe(true);
    expect(world.panelState().recommend.source).toBe('measured');
  });
});

describe('非本地引擎的推荐状态', () => {
  it('云端模式下不会一直宣称「正在收集实测 0/3」', () => {
    const { world } = harness((cfg) => { cfg.ttsEngine = 'cloud'; });
    const recommend = world.panelState().recommend;
    expect(recommend.source).toBe('prior');
    expect(recommend.samples).toBe(0);
    expect(recommend.collecting).toBe(false);
    expect(recommend.rtf).toBeNull();
  });

  it('不启用时推荐行也不显示为收集中', () => {
    const { world } = harness((cfg) => { cfg.ttsEngine = 'none'; });
    const recommend = world.panelState().recommend;
    expect(recommend.collecting).toBe(false);
    expect(recommend.source).toBe('prior');
  });
});
