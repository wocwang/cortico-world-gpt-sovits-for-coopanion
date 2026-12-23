import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { GptSovitsWorld } from '../src/world.ts';

function harness(): { world: GptSovitsWorld; cfg: GptSovitsConfigSection; warns: string[] } {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.autoStart = false;
  cfg.playLocally = true;
  const warns: string[] = [];
  const w = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: mkdtempSync(join(tmpdir(), 'gsv-prefix-')),
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
    modelsRoot: () => join(tmpdir(), 'gsv-models'),
    persist: (patch) => { Object.assign(cfg, patch); },
    secret: () => '',
  });
  (w as unknown as { log: unknown }).log = { warn: (msg: string) => { warns.push(msg); }, info: () => {} };
  (w as unknown as { player: unknown }).player = {
    write: async () => {}, flush: () => {}, cut: () => {}, close: () => {},
  };
  return { world: w, cfg, warns };
}

type HostInternals = {
  host: unknown;
  syncPrefix(): void;
  announce(available: boolean, detail?: string): void;
};

function attachRefreshHost(world: GptSovitsWorld, onRefresh: () => Promise<void>): void {
  (world as unknown as HostInternals).host = {
    log: { warn: () => {}, info: () => {} },
    pushEvent: async (event: unknown) => event,
    refreshPrefix: onRefresh,
  };
}

const sync = (world: GptSovitsWorld): void => (world as unknown as HostInternals).syncPrefix();

describe('Cortico 0.3.0 refreshPrefix 可选接入', () => {
  it('工具/提示词依赖的配置变化时请求重建前缀，同一指纹不重复请求', () => {
    const { world, cfg } = harness();
    let calls = 0;
    attachRefreshHost(world, async () => { calls++; });
    // 第一次只记录基线（start 时也是这样），不请求重建。
    sync(world);
    expect(calls).toBe(0);

    cfg.shareAudio = true;
    sync(world);
    sync(world);
    expect(calls).toBe(1);

    cfg.textLang = 'ja';
    sync(world);
    expect(calls).toBe(2);
  });

  it('面板 setConfigValue 写入相关配置后立即同步（不等下一秒轮询）', async () => {
    const { world } = harness();
    let calls = 0;
    attachRefreshHost(world, async () => { calls++; });
    sync(world);
    expect(calls).toBe(0);

    await world.invoke('voice', 'setConfigValue', ['worlds.gpt-sovits.qqbotVoice', true]);
    expect(calls).toBe(1);
    expect(world.envPromptVars()['sovits.qqbot']).toContain('qqbot_send_message');
  });

  it('开/关模型自主判断情绪后立即同步', async () => {
    const { world } = harness();
    let calls = 0;
    attachRefreshHost(world, async () => { calls++; });
    sync(world);
    expect(calls).toBe(0);

    await world.invoke('voices', 'setEmotionAuto', [true]);
    expect(calls).toBe(1);
  });

  it('引擎可用性变化（announce）也会请求重建前缀', () => {
    const { world } = harness();
    let calls = 0;
    attachRefreshHost(world, async () => { calls++; });
    (world as unknown as HostInternals).announce(true);
    expect(calls).toBe(1);
  });

  it('宿主没有 refreshPrefix（0.2.x）时静默跳过，不影响原有事件', async () => {
    const { world, cfg } = harness();
    const events: string[] = [];
    (world as unknown as HostInternals).host = {
      log: { warn: () => {}, info: () => {} },
      pushEvent: async (event: { type: string }) => { events.push(event.type); return event; },
    };
    sync(world);
    cfg.channelVoice = true;
    expect(() => sync(world)).not.toThrow();
    await world.invoke('voices', 'setEmotionAuto', [true]);
    expect(events).toContain('gpt-sovits.emotions');
  });

  it('refreshPrefix 抛错或拒绝时只记告警，不冒泡到面板/工具', async () => {
    const { world, cfg, warns } = harness();
    attachRefreshHost(world, async () => { throw new Error('host boom'); });
    sync(world);
    cfg.shareAudio = true;
    sync(world);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warns).toContain('重建系统前缀失败');
  });
});
