import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { GptSovitsWorld } from '../src/world.ts';

function harness(): { world: GptSovitsWorld; cfg: GptSovitsConfigSection; patches: Record<string, unknown>[] } {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  const patches: Record<string, unknown>[] = [];
  const world = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: mkdtempSync(join(tmpdir(), 'gsv-hints-')),
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
    modelsRoot: () => join(tmpdir(), 'gsv-models'),
    persist: (patch) => {
      patches.push(patch as Record<string, unknown>);
      Object.assign(cfg, patch);
    },
    secret: () => '',
  });
  return { world, cfg, patches };
}

describe('引擎推荐行的「不再提醒」', () => {
  it('默认显示；关闭后持久化并隐藏；重新打开后恢复', async () => {
    const { world, cfg, patches } = harness();
    let state = await world.invoke('voice', 'state', []) as { recommendHints: boolean };
    expect(state.recommendHints).toBe(true);

    state = await world.invoke('voice', 'setRecommendHints', [false]) as { recommendHints: boolean };
    expect(state.recommendHints).toBe(false);
    expect(cfg.recommendHints).toBe(false);
    expect(patches).toContainEqual({ recommendHints: false });

    state = await world.invoke('voice', 'setRecommendHints', [true]) as { recommendHints: boolean };
    expect(state.recommendHints).toBe(true);
    expect(cfg.recommendHints).toBe(true);
    expect(patches).toContainEqual({ recommendHints: true });
  });
});
