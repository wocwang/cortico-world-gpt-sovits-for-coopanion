import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { wavBytes } from '../src/wav.ts';
import { GptSovitsWorld } from '../src/world.ts';

/** 假 gsv_server：/health 就绪，/tts 回一段 48 kHz 的 WAV，并记录收到的请求。 */
const requests: Array<{ path: string; body: string }> = [];
const pcm = Buffer.alloc(4800);
const wav = wavBytes(pcm, 48_000);
const server: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    requests.push({ path: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') });
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, engine: 'ready' }));
      return;
    }
    if (req.url === '/tts') {
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(wav);
      return;
    }
    res.writeHead(404).end();
  });
});
let port = 0;

async function listen(): Promise<void> {
  if (port) return;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : 0;
    resolve();
  }));
}

afterAll(() => { server.close(); });
afterEach(() => { requests.length = 0; });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function world(): { world: GptSovitsWorld; cfg: GptSovitsConfigSection; dataDir: string } {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.ttsEngine = 'local';
  cfg.localBackend = 'gsv-cpp';
  cfg.playLocally = true;
  cfg.textLang = 'zh';
  const dataDir = mkdtempSync(join(tmpdir(), 'gsv-world-'));
  const w = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir,
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
    modelsRoot: () => join(tmpdir(), 'gsv-models'),
    persist: (patch) => {
      const { voice, ...rest } = patch as Partial<GptSovitsConfigSection>;
      Object.assign(cfg, rest);
      if (voice) Object.assign(cfg.voice, voice);
    },
    secret: () => '',
  });
  (w as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  (w as unknown as { player: unknown }).player = {
    write: async () => {},
    flush: () => {},
    cut: () => {},
  };
  return { world: w, cfg, dataDir };
}

describe('gsv.cpp 作为本地后端', () => {
  it('连已有服务时用 stream:true 合成，并且不调用 /set_sovits_weights', async () => {
    await listen();
    const { world: w, cfg } = world();
    cfg.gsvCppUrl = `http://127.0.0.1:${port}`;
    cfg.autoStart = false;

    await w.invoke('voice', 'start', []);
    let ready = false;
    for (let i = 0; i < 50; i++) {
      const state = await w.invoke('voice', 'state', []) as {
        gsv: { server: { phase: string; warmed: boolean } };
      };
      if (state.gsv.server.phase === 'ready' && state.gsv.server.warmed) { ready = true; break; }
      await sleep(100);
    }
    expect(ready).toBe(true);

    // 侧边栏灯要跟着 gsv 服务亮，而不是 PyTorch 那份停着的状态。
    expect(w.webUi('zh').lamps?.[0]?.state).toBe('online');

    const spoken = await w.invoke('voice', 'test', ['你好']) as { text: string };
    expect(spoken.text).toContain('Said');

    const tts = requests.filter((r) => r.path === '/tts');
    expect(tts.length).toBeGreaterThan(0);
    const body = JSON.parse(tts[0].body) as Record<string, unknown>;
    expect(body.stream).toBe(true);
    expect(body).not.toHaveProperty('streaming_mode');
    expect(body).not.toHaveProperty('text_split_method');
    expect(body.sample_steps).toBe(4);
    expect(requests.some((r) => r.path.startsWith('/set_sovits_weights'))).toBe(false);
    expect(requests.some((r) => r.path.startsWith('/set_gpt_weights'))).toBe(false);

    await w.invoke('voice', 'stop', []);
  });

  it('本机外放：回执等到音频写进声卡（气泡与首声对齐）', async () => {
    await listen();
    const { world: w, cfg } = world();
    cfg.gsvCppUrl = `http://127.0.0.1:${port}`;
    cfg.autoStart = false;
    cfg.playLocally = true;

    await w.invoke('voice', 'start', []);
    for (let i = 0; i < 50; i++) {
      const state = await w.invoke('voice', 'state', []) as { gsv: { server: { phase: string; warmed: boolean } } };
      if (state.gsv.server.phase === 'ready' && state.gsv.server.warmed) break;
      await sleep(100);
    }

    // 假的宿主事件库：只有一条十分钟前的旧气泡，说明桌宠在用；本轮没有新的 pet_say。
    const events: Array<Record<string, unknown>> = [{
      cursor: 50, type: 'desktop-pet.self', ts: new Date(Date.now() - 600_000).toISOString(),
      source: 'desktop-pet', origin: 'internal', text: '旧气泡', meta: { kind: 'say' },
    }];
    const cursor = 100;
    const store = {
      latestCursor: () => cursor,
      range: (q: { fromCursor?: number; toCursor?: number; limit?: number }) => {
        const list = events.filter((e) => (q.fromCursor === undefined || (e.cursor as number) >= q.fromCursor)
          && (q.toCursor === undefined || (e.cursor as number) <= q.toCursor));
        return list.slice(-(q.limit ?? list.length));
      },
      get: () => undefined,
      around: () => [],
      grep: () => [],
    };
    (w as unknown as { host: unknown }).host = {
      log: { warn: () => {}, info: () => {} },
      store,
      pushEvent: async () => ({}),
    };
    const writes: number[] = [];
    const order: string[] = [];
    (w as unknown as { player: unknown }).player = {
      write: async () => { writes.push(Date.now()); order.push('write'); },
      flush: () => {},
      cut: () => {},
    };
    const say = w.tools().find((tool) => tool.name === 'sovits_speak')!;
    const t0 = Date.now();
    const out = await say.handler({ text: '你好' }, {} as never) as { text: string };
    order.push('returned');
    const returned = Date.now() - t0;
    expect(out.text).toContain('Said');
    expect(returned).toBeLessThan(1000);
    // 回执在首块音频写进声卡之后才返回，后面的 pet_say 气泡才会和声音同时出现。
    expect(writes.length).toBeGreaterThan(0);
    expect(writes[0]! - t0).toBeLessThan(1500);
    expect(order.indexOf('write')).toBeLessThan(order.indexOf('returned'));

    await w.invoke('voice', 'stop', []);
  });

  it('运行中改 gsv.cpp 设备/地址/目录会重启服务，而不是只写配置', async () => {
    await listen();
    const { world: w, cfg } = world();
    cfg.gsvCppUrl = `http://127.0.0.1:${port}`;
    cfg.autoStart = false;
    await w.invoke('voice', 'start', []);
    for (let i = 0; i < 50; i++) {
      const state = await w.invoke('voice', 'state', []) as { gsv: { server: { phase: string; warmed: boolean } } };
      if (state.gsv.server.phase === 'ready' && state.gsv.server.warmed) break;
      await sleep(100);
    }
    requests.length = 0;
    await w.invoke('voice', 'setGsvDevice', ['cpu']);
    expect(cfg.gsvCppDevice).toBe('cpu');
    let restarted = false;
    for (let i = 0; i < 50; i++) {
      const state = await w.invoke('voice', 'state', []) as { gsv: { server: { phase: string; warmed: boolean } } };
      if (requests.some((r) => r.path === '/health') && requests.some((r) => r.path === '/tts')
        && state.gsv.server.phase === 'ready' && state.gsv.server.warmed) {
        restarted = true;
        break;
      }
      await sleep(100);
    }
    expect(restarted).toBe(true);
    await w.invoke('voice', 'stop', []);
    await w.invoke('voice', 'setGsvDevice', ['1']);
    expect(cfg.gsvCppDevice).toBe('vulkan:1');
    expect(w.panelState().gsv.device).toBe('vulkan:1');
  });

  it('gsv.cpp 自动选卡时面板回显自动选中的第一个 GPU；外部已有服务不回显本地设备', () => {
    const { world: w, cfg, dataDir } = world();
    cfg.gsvCppDevice = 'vulkan';
    const root = join(dataDir, 'gsv-root');
    cfg.gsvCppDir = root;
    const internals = w as unknown as {
      gsv: { state: () => unknown; stop: () => Promise<void> };
      gsvReport: () => unknown;
      gsvDevicesCache: unknown;
    };
    internals.gsv = {
      state: () => ({ phase: 'ready', url: 'http://127.0.0.1:1', pid: 1, detail: null, startMs: 10, external: false, device: 'vulkan' }),
      stop: async () => {},
    } as never;
    internals.gsvReport = () => ({
      root, ok: true, exe: join(root, 'gsv_server.exe'), models: root, python: null, sidecar: null, problem: null, searched: [root],
    });
    internals.gsvDevicesCache = { root, at: Date.now(), devices: [{ index: 0, name: 'RTX Test 0' }, { index: 1, name: 'RTX Test 1' }] };
    const st = w.panelState();
    expect(st.gsv.device).toBe('vulkan');
    expect(st.gsv.deviceActual).toBe('vulkan:0');
    expect(st.gsv.devices[0]?.name).toBe('RTX Test 0');
    internals.gsv = {
      state: () => ({ phase: 'ready', url: 'http://127.0.0.1:1', pid: null, detail: null, startMs: 10, external: true }),
      stop: async () => {},
    } as never;
    expect(w.panelState().gsv.deviceActual).toBeNull();
  });

  it('切回 PyTorch 后本地后端恢复 torch', async () => {
    const { world: w, cfg } = world();
    cfg.gsvCppUrl = 'http://127.0.0.1:1';
    cfg.autoStart = false;
    const state = await w.invoke('voice', 'setEngine', ['local', { localBackend: 'torch' }]) as {
      localBackend: string;
    };
    expect(state.localBackend).toBe('torch');
    await w.invoke('voice', 'stop', []);
  });

  it('gsv.cpp 复用情绪参考：面板列出、选用与自动判断，/tts 带上情绪参考与台本', async () => {
    await listen();
    const { world: w, cfg, dataDir } = world();
    cfg.gsvCppUrl = `http://127.0.0.1:${port}`;
    cfg.autoStart = false;
    mkdirSync(join(dataDir, 'voices'), { recursive: true });
    const baseAudio = join(dataDir, 'voices', 'base.wav');
    const baseWav = wavBytes(Buffer.alloc(24_000 * 4 * 2), 24_000);
    writeFileSync(baseAudio, baseWav);
    cfg.voices = [{ id: 'cv-test', name: '测试', audio: baseAudio, text: '基础台本。', weights: { gpt: '', sovits: '' } }];
    cfg.voice = { preset: 'cv-test', name: '测试', audio: baseAudio, text: '基础台本。', emotion: '' };

    const added = await w.invoke('voices', 'emotionAdd', ['cv-test', '开心', baseWav.toString('base64'), '开心台本。']) as {
      emotions: Array<{ id: string; name: string; audio: string; text: string; editable: boolean }>;
    };
    expect(added.emotions).toHaveLength(1);
    const emo = added.emotions[0]!;
    expect(emo).toMatchObject({ name: '开心', text: '开心台本。', editable: true });
    expect(w.panelState().emotions.map((e) => e.name)).toEqual(['开心']);

    await w.invoke('voices', 'useEmotion', [emo.id]);
    expect(w.panelState().voice?.emotion).toBe(emo.id);
    expect((w as unknown as { emotionAutoNames: () => string[] }).emotionAutoNames()).toEqual([]);
    await w.invoke('voices', 'setEmotionAuto', [true]);
    expect((w as unknown as { emotionAutoNames: () => string[] }).emotionAutoNames()).toEqual(['开心']);

    await w.invoke('voice', 'start', []);
    for (let i = 0; i < 50; i++) {
      const state = await w.invoke('voice', 'state', []) as { gsv: { server: { phase: string; warmed: boolean } } };
      if (state.gsv.server.phase === 'ready' && state.gsv.server.warmed) break;
      await sleep(100);
    }
    requests.length = 0;
    const tool = w.tools().find((item) => item.name === 'sovits_speak')!;
    const out = await tool.handler({ text: '你好', emotion: '开心' }, {} as never) as { text: string; failed?: boolean };
    expect(out.failed).toBeUndefined();
    for (let i = 0; i < 50 && !requests.some((r) => r.path === '/tts'); i++) await sleep(50);
    const tts = requests.filter((r) => r.path === '/tts');
    expect(tts.length).toBeGreaterThan(0);
    const body = JSON.parse(tts.at(-1)!.body) as Record<string, unknown>;
    expect(body.prompt_text).toBe('开心台本。');
    expect(body.ref_audio_path).toBe(emo.audio);
    expect(body.prompt_lang).toBe('zh');
    await w.invoke('voice', 'stop', []);
  });

  it('模型自主判断情绪：emotion 参数常驻工具声明，热改开关/可用情绪会推事件告知模型', async () => {
    const { world: w, cfg, dataDir } = world();
    mkdirSync(join(dataDir, 'voices'), { recursive: true });
    const baseAudio = join(dataDir, 'voices', 'base.wav');
    const baseWav = wavBytes(Buffer.alloc(24_000 * 4 * 2), 24_000);
    writeFileSync(baseAudio, baseWav);
    cfg.voices = [{ id: 'cv-test', name: '测试', audio: baseAudio, text: '基础台本。', weights: { gpt: '', sovits: '' } }];
    cfg.voice = { preset: 'cv-test', name: '测试', audio: baseAudio, text: '基础台本。', emotion: '' };
    const added = await w.invoke('voices', 'emotionAdd', ['cv-test', '开心', baseWav.toString('base64'), '开心台本。']) as {
      emotions: Array<{ id: string; name: string }>;
    };
    expect(added.emotions).toHaveLength(1);

    // 即使还没开启自动情绪、没有可用名称，工具里也保留 emotion 参数位：
    // 宿主只在启动/重载前缀时装配工具表，热改配置不会刷新 schema。
    const speak = w.tools().find((item) => item.name === 'sovits_speak')!;
    const property = (speak.parameters as { properties: Record<string, { description?: string; enum?: string[] }> }).properties.emotion!;
    expect(property).toBeTruthy();
    expect(property.enum).toBeUndefined();

    const events: Array<{ type: string; text: string }> = [];
    (w as unknown as { host: unknown }).host = {
      log: { warn: () => {}, info: () => {} },
      pushEvent: async (event: { type: string; text: string }) => { events.push(event); return event; },
    };
    await w.invoke('voices', 'setEmotionAuto', [true]);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('gpt-sovits.emotions');
    expect(events[0]!.text).toContain('开心');
    expect(events[0]!.text).toContain('sovits_speak');
    const enabled = w.tools().find((item) => item.name === 'sovits_speak')!;
    const enabledProp = (enabled.parameters as { properties: Record<string, { enum?: string[] }> }).properties.emotion!;
    expect(enabledProp.enum).toEqual(['开心']);
    expect(w.envPromptVars()['sovits.emotions']).toContain('gpt-sovits.emotions');

    // 每秒轮询不会重复推同一条事件。
    (w as unknown as { syncEmotionContext: () => void }).syncEmotionContext();
    expect(events).toHaveLength(1);

    await w.invoke('voices', 'setEmotionAuto', [false]);
    expect(events).toHaveLength(2);
    expect(events[1]!.text).toContain('关闭');
  });
});
