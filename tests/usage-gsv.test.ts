import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { GSV_EXTRACT_BYTES, GSV_VERSION, RUNTIME_VERSION } from '../src/catalog.ts';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { GptSovitsWorld, type UsageState } from '../src/world.ts';

const dirs: string[] = [];
const makeDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function world(root: string, models: string): { w: GptSovitsWorld; cfg: GptSovitsConfigSection } {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.ttsEngine = 'local';
  cfg.localBackend = 'gsv-cpp';
  const w = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: makeDir('usage-gsv-data-'),
    botDir: tmpdir(),
    runtimesRoot: () => root,
    modelsRoot: () => models,
    persist: (patch) => { Object.assign(cfg, patch); },
    secret: () => '',
  });
  (w as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  (w as unknown as { player: unknown }).player = { write: async () => {}, flush: () => {}, cut: () => {} };
  return { w, cfg };
}

describe('已安装模型里的 gsv.cpp 一键包', () => {
  it('把 runtimes/gsv-cpp/<版本> 的占用列出来，并识别未下完的包', async () => {
    const root = makeDir('usage-gsv-rt-');
    const models = makeDir('usage-gsv-models-');
    mkdirSync(join(root, 'gpt-sovits', RUNTIME_VERSION, 'cuda'), { recursive: true });
    const gsv = join(root, 'gsv-cpp', GSV_VERSION);
    mkdirSync(join(gsv, 'runtime', 'models'), { recursive: true });
    writeFileSync(join(gsv, 'runtime', 'models', 'gsv-ar-q8.gguf'), 'x');
    const partial = join(root, 'gsv-cpp', `${GSV_VERSION}.partial`);
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, 'GSV.CPP-win64.zip'), Buffer.alloc(1234));

    const state = await world(root, models).w.invoke('voice', 'usage', ['refresh']) as UsageState;
    const byId = new Map(state.items.map((item) => [item.id, item]));
    expect(byId.get(GSV_VERSION)?.kind).toBe('gsv');
    expect(byId.get(GSV_VERSION)?.bytes).toBe(GSV_EXTRACT_BYTES);
    expect(byId.get(`${GSV_VERSION}.partial`)?.kind).toBe('gsv-partial');
    expect(byId.get(`${GSV_VERSION}.partial`)?.bytes).toBe(1234);
  });

  it('可以按条目卸载 gsv.cpp 一键包', async () => {
    const root = makeDir('usage-gsv-rt-');
    const models = makeDir('usage-gsv-models-');
    const gsv = join(root, 'gsv-cpp', GSV_VERSION);
    mkdirSync(join(gsv, 'runtime', 'models'), { recursive: true });
    writeFileSync(join(gsv, 'runtime', 'models', 'gsv-ar-q8.gguf'), 'x');

    const { w } = world(root, models);
    const res = await w.invoke('voice', 'uninstall', [GSV_VERSION]) as {
      removed: { id: string; bytes: number };
      usage: UsageState;
    };
    expect(res.removed.id).toBe(GSV_VERSION);
    expect(existsSync(gsv)).toBe(false);
    expect(res.usage.items.some((item) => item.id === GSV_VERSION)).toBe(false);
    await w.invoke('voice', 'stop', []);
  });

  it('重新下载前先停服，成功后切到托管目录', async () => {
    const root = makeDir('usage-gsv-rt-');
    const models = makeDir('usage-gsv-models-');
    const { w, cfg } = world(root, models);
    const managed = join(root, 'gsv-cpp', GSV_VERSION);
    const order: string[] = [];
    (w as unknown as { gsvJob: unknown }).gsvJob = {
      install: async () => { order.push('install'); },
      status: () => ({ phase: 'ready', done: 0, total: 0, detail: null }),
      dir: () => managed,
      bytes: () => 0,
      cancel: () => {},
    };
    (w as unknown as { gsv: unknown }).gsv = {
      stop: async () => { order.push('stop'); },
      start: async () => {},
      state: () => ({ phase: 'stopped', url: null, pid: null, detail: null, startMs: null, external: false }),
    };

    await w.invoke('voice', 'gsvReinstall', []);
    await Promise.resolve();
    expect(order.slice(0, 2)).toEqual(['stop', 'install']);
    expect(cfg.gsvCppDir).toBe(managed);
  });
});
