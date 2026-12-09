import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { stateWords } from '../src/i18n.ts';
import { GptSovitsWorld } from '../src/world.ts';

function harness(engine: 'local' | 'cloud'): {
  world: GptSovitsWorld;
  cfg: GptSovitsConfigSection;
  stateZh: () => string;
  stateEn: () => string;
} {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.ttsEngine = engine;
  cfg.promptLanguage = 'zh';
  const world = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: mkdtempSync(join(tmpdir(), 'gsv-state-')),
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
    modelsRoot: () => join(tmpdir(), 'gsv-models'),
    persist: (patch) => { Object.assign(cfg, patch); },
    secret: () => '',
  });
  (world as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  return {
    world,
    cfg,
    stateZh: () => world.envPromptVars()['sovits.state']!,
    // HTTP API 的 stateText 就是这个调用，单独断言一次防止它被漏掉。
    stateEn: () => (world as unknown as { stateFor: (w: ReturnType<typeof stateWords>) => string }).stateFor(stateWords('en')),
  };
}

describe('stateFor 按引擎分流', () => {
  it('云端已配置时，本地推理服务没起也算可用', async () => {
    const { world, cfg, stateZh, stateEn } = harness('cloud');
    cfg.cloudBaseUrl = 'https://api.openai.com/v1';
    cfg.cloudModel = 'tts-1';
    cfg.cloudVoiceId = 'alloy';
    await world.invoke('voice', 'saveCloudKey', ['sk-test-123456']);

    expect(stateZh()).toBe('可用');
    expect(stateEn()).toBe('available');
  });

  it('云端未配置时给出 cloudIssue 的原因，而不是本地未安装', () => {
    const { cfg, stateZh, stateEn } = harness('cloud');
    cfg.cloudBaseUrl = '';

    expect(stateZh()).toContain('the cloud base URL is empty');
    expect(stateZh()).not.toContain('未安装');
    expect(stateEn()).toContain('the cloud base URL is empty');
  });

  it('本地路径保持原逻辑：本地服务没起时不会误判为云端可用', () => {
    const { cfg, stateZh, stateEn } = harness('local');
    // 即使云端配置完整，本地引擎也不该走 cloudReady()。
    cfg.cloudBaseUrl = 'https://api.openai.com/v1';
    cfg.cloudVoiceId = 'alloy';

    expect(stateZh()).not.toBe('可用');
    expect(stateEn()).not.toBe('available');
  });
});
