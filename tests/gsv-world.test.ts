import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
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

function world(): { world: GptSovitsWorld; cfg: GptSovitsConfigSection } {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.ttsEngine = 'local';
  cfg.localBackend = 'gsv-cpp';
  cfg.playLocally = true;
  cfg.textLang = 'zh';
  const w = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: mkdtempSync(join(tmpdir(), 'gsv-world-')),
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

  it('开播前等 pet_say 的气泡事件，气泡出现后立刻出声', async () => {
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

    // 假的宿主事件库：先放一条十分钟前的旧气泡，说明桌宠在用；新气泡在调用后 300 ms 才出现。
    const events: Array<Record<string, unknown>> = [{
      cursor: 50, type: 'desktop-pet.self', ts: new Date(Date.now() - 600_000).toISOString(),
      source: 'desktop-pet', origin: 'internal', text: '旧气泡', meta: { kind: 'say' },
    }];
    let cursor = 100;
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
    (w as unknown as { player: unknown }).player = {
      write: async () => { writes.push(Date.now()); },
      flush: () => {},
      cut: () => {},
    };
    const say = w.tools().find((tool) => tool.name === 'sovits_speak')!;
    const t0 = Date.now();
    const call = say.handler({ text: '你好' }, {} as never) as Promise<{ text: string }>;
    await sleep(300);
    cursor = 101;
    events.push({
      cursor, type: 'desktop-pet.self', ts: new Date().toISOString(),
      source: 'desktop-pet', origin: 'internal', text: '你好', meta: { kind: 'say' },
    });
    await call;
    const first = writes[0] - t0;
    // 气泡 300 ms 才出现：声音必须等它，而不是第一块音频（约几十毫秒）就响。
    expect(first).toBeGreaterThanOrEqual(250);
    expect(first).toBeLessThan(1600);

    await w.invoke('voice', 'stop', []);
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
});
