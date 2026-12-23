import { createServer, type Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { GPT_SOVITS } from '../src/definition.ts';
import { GptSovitsWorld } from '../src/world.ts';

const base = {
  timezone: 'Asia/Shanghai',
  runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
  modelsRoot: () => join(tmpdir(), 'gsv-models'),
};

function harness(overrides: Partial<GptSovitsConfigSection> = {}, opts: {
  secret?: (name: string) => string;
  storeSecret?: (name: string, value: string) => void;
} = {}): {
  world: GptSovitsWorld;
  cfg: GptSovitsConfigSection;
  botDir: string;
  dataDir: string;
  patches: Record<string, unknown>[];
} {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.autoStart = false;
  cfg.playLocally = true;
  Object.assign(cfg, overrides);
  const botDir = mkdtempSync(join(tmpdir(), 'gsv-bot-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'gsv-data-'));
  const patches: Record<string, unknown>[] = [];
  const world = new GptSovitsWorld({
    cfg,
    ...base,
    dataDir,
    botDir,
    persist: (patch) => { patches.push(patch as Record<string, unknown>); Object.assign(cfg, patch); },
    secret: opts.secret ?? (() => ''),
    ...(opts.storeSecret ? { storeSecret: opts.storeSecret } : {}),
  });
  (world as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  (world as unknown as { player: unknown }).player = {
    write: async () => {}, flush: () => {}, cut: () => {}, close: () => {},
  };
  return { world, cfg, botDir, dataDir, patches };
}

type Internals = { host: unknown; effectivePlaybackLeadRatio(): number };

const json = (res: import('node:http').ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function apiServer(handlers: {
  groups?: unknown[];
  onPost?: (body: { group: string; values: Record<string, unknown> }) => { status?: number; body?: unknown };
}): Promise<{ port: number; server: Server; posts: Array<{ group: string; values: Record<string, unknown> }> }> {
  const posts: Array<{ group: string; values: Record<string, unknown> }> = [];
  const groups = handlers.groups ?? [{
    group: {
      id: 'world:qqbot-voice',
      schema: {
        properties: {
          'worlds.qqbot.voice.enabled': {},
          'worlds.qqbot.voice.provider': {},
          'worlds.qqbot.voice.tts': {},
          'worlds.qqbot.voice.voiceBaseUrl': {},
          'worlds.qqbot.voice.voiceVoice': {},
          'worlds.qqbot.voice.voiceTtsModel': {},
          'worlds.qqbot.voice.voiceTimeout': {},
        },
      },
    },
    values: {
      'worlds.qqbot.voice.enabled': true,
      'worlds.qqbot.voice.provider': 'local',
      'worlds.qqbot.voice.tts': true,
      'worlds.qqbot.voice.voiceBaseUrl': 'http://127.0.0.1:9880',
      'worlds.qqbot.voice.voiceVoice': 'dfy',
    },
  }];
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/config') {
      json(res, 200, { groups });
      return;
    }
    if (req.method === 'POST' && req.url === '/api/config') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { group: string; values: Record<string, unknown> };
        posts.push(body);
        const out = handlers.onPost?.(body) ?? { status: 200, body: { ok: true } };
        json(res, out.status ?? 200, out.body ?? { ok: true });
      });
      return;
    }
    json(res, 404, { error: 'not found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return { port: typeof address === 'object' && address ? address.port : 0, server, posts };
}

const coreHost = (port: number): unknown => ({
  log: { warn: () => {}, info: () => {} },
  pushEvent: async (event: unknown) => event,
  coreApi: () => ({ url: `http://127.0.0.1:${port}`, headers: { authorization: 'Bearer test-token' } }),
});

describe('Cortico 0.3.0 host.coreApi() 替代 botDir 读写', () => {
  it('qqGuide 通过 Core 配置接口读取 QQ 语音配置', async () => {
    const api = await apiServer({});
    try {
      const { world } = harness({ httpApi: true, httpPort: 9880 });
      (world as unknown as Internals).host = coreHost(api.port);
      const guide = await world.invoke('voice', 'qqGuide', []) as {
        installed: boolean;
        current: { enabled: boolean; provider: string; voiceBaseUrl: string; voiceVoice: string } | null;
        path: string;
      };
      expect(guide.installed).toBe(true);
      expect(guide.current).toMatchObject({ enabled: true, provider: 'local', voiceBaseUrl: 'http://127.0.0.1:9880', voiceVoice: 'dfy' });
      expect(guide.path).toContain('Core API');
    } finally {
      api.server.close();
    }
  });

  it('writeQqVoice 通过 POST /api/config 写入 QQ 语音组，不再改 botDir 文件', async () => {
    const api = await apiServer({});
    try {
      const { world, cfg } = harness();
      (world as unknown as Internals).host = coreHost(api.port);
      const out = await world.invoke('voice', 'writeQqVoice', []) as { ok: boolean; path: string };
      expect(out.ok).toBe(true);
      expect(out.path).toContain('world:qqbot-voice');
      expect(cfg.httpApi).toBe(true);
      expect(api.posts).toHaveLength(1);
      expect(api.posts[0]!.group).toBe('world:qqbot-voice');
      expect(api.posts[0]!.values).toMatchObject({
        'worlds.qqbot.voice.enabled': true,
        'worlds.qqbot.voice.provider': 'local',
        'worlds.qqbot.voice.tts': true,
        'worlds.qqbot.voice.voiceBaseUrl': 'http://127.0.0.1:9880',
        'worlds.qqbot.voice.voiceVoice': cfg.voice.preset,
      });
    } finally {
      api.server.close();
    }
  });

  it('没有 Core API 的旧宿主仍按原方式读写部署 config.json', async () => {
    const { world, botDir } = harness();
    writeFileSync(join(botDir, 'config.json'), JSON.stringify({
      worlds: { qqbot: { voice: { enabled: false, provider: 'native', tts: false, voiceBaseUrl: '', voiceVoice: '' } } },
    }));
    const guide = await world.invoke('voice', 'qqGuide', []) as { installed: boolean; current: { provider: string } | null; path: string };
    expect(guide.installed).toBe(true);
    expect(guide.current?.provider).toBe('native');
    expect(guide.path).toBe(join(botDir, 'config.json'));
    const out = await world.invoke('voice', 'writeQqVoice', []) as { ok: boolean; path: string };
    expect(out.ok).toBe(true);
    expect(out.path).toBe(join(botDir, 'config.json'));
  });

  it('playbackLead 显式 0：旧宿主仍读 config.json；3.0 宿主不读 Core 文件，改用持久化标记', async () => {
    const api = await apiServer({});
    try {
      const { world, cfg, botDir } = harness({ tier: 'cpu', playbackLead: 0 });
      writeFileSync(join(botDir, 'config.json'), JSON.stringify({ worlds: { 'gpt-sovits': { playbackLead: 0 } } }));
      const ratio = (): number => (world as unknown as Internals).effectivePlaybackLeadRatio();
      expect(ratio()).toBe(0);

      (world as unknown as Internals).host = coreHost(api.port);
      expect(ratio()).toBeCloseTo(0.4, 6);

      // 面板设置后写内部标记，3.0 宿主上显式 0 也会被尊重。
      await world.invoke('voice', 'setConfigValue', ['worlds.gpt-sovits.playbackLead', 0]);
      expect(cfg.playbackLeadSet).toBe(true);
      expect(ratio()).toBe(0);
    } finally {
      api.server.close();
    }
  });
});

describe('Cortico 0.3.0 其他前置改造', () => {
  it('固定 templ 包装 + sovits.prompt：切换 promptLanguage 不改声明路径，正文按语言渲染', () => {
    const { world, cfg } = harness();
    const pathZh = world.webUi('zh').promptDocs?.[0]?.path;
    const zh = world.envPromptVars()['sovits.prompt'] ?? '';
    expect(zh).toContain('先调用 `sovits_speak`');
    expect(zh).not.toContain('{{sovits.');
    cfg.promptLanguage = 'en';
    expect(world.webUi('zh').promptDocs?.[0]?.path).toBe(pathZh);
    const en = world.envPromptVars()['sovits.prompt'] ?? '';
    expect(en).toContain('call `sovits_speak` first in the same reply');
    expect(en).not.toContain('{{sovits.');
  });

  it('默认配置下 sovits_speak 的工具描述与 describe.tools 完全一致', () => {
    const { world } = harness();
    const runtime = world.tools().find((tool) => tool.name === 'sovits_speak')!.description;
    const declared = GPT_SOVITS.describe?.tools.find((tool) => tool.name === 'sovits_speak')?.description;
    expect(runtime).toBe(declared);
  });

  it('coreApi 触发 syncPrefix：setEngine 后立即请求重建前缀', async () => {
    const { world } = harness();
    let calls = 0;
    (world as unknown as Internals).host = {
      log: { warn: () => {}, info: () => {} },
      pushEvent: async (event: unknown) => event,
      refreshPrefix: async () => { calls++; },
    };
    (world as unknown as { syncPrefix(): void }).syncPrefix();
    expect(calls).toBe(0);
    await world.invoke('voice', 'setEngine', ['cloud']);
    expect(calls).toBe(1);
  });

  it('cloud 主密钥缺失时通过 storeSecret 写入宿主', async () => {
    let saved = '';
    const { world, cfg } = harness({ ttsEngine: 'cloud', cloudBaseUrl: 'https://api.openai.com/v1', cloudModel: 'tts-1', cloudVoiceId: 'alloy' }, {
      storeSecret: (_name, value) => { saved = value; },
    });
    await world.invoke('voice', 'saveCloudKey', ['sk-test-12345678']);
    expect(saved).not.toBe('');
    expect(cfg.cloudKeyMask).toContain('…');
  });

  it('stop 后 shutdownVerification 返回缓存的本机服务与 HTTP 接口检查', async () => {
    const { world, cfg } = harness();
    await world.stop();
    const zh = world.shutdownVerification('zh');
    expect(zh.map((c) => c.key)).toEqual(['gpt-sovits.local-service', 'gpt-sovits.http-api']);
    expect(zh.every((c) => c.status === 'verified-ended')).toBe(true);
    expect(zh[0]!.label).toBe('本机语音推理服务');
    expect(world.shutdownVerification('en')[0]!.label).toBe('Local speech inference service');

    cfg.ttsEngine = 'cloud';
    await world.stop();
    const en = world.shutdownVerification('en');
    expect(en[0]!.status).toBe('verified-ended');
    expect(en[0]!.detail).toContain('cloud engine');
  });

  it('manifest 声明了 Link 所需密钥名', async () => {
    const pkg = JSON.parse(await import('node:fs').then((m) => m.promises.readFile(new URL('../package.json', import.meta.url), 'utf8'))) as {
      cortico?: { secrets?: string[] };
    };
    expect(pkg.cortico?.secrets).toContain('CORTICO_SECRET_KEY');
  });
});
