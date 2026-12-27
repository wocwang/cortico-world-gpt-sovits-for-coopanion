import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import { isTranslateLang, TRANSLATE_LANGS, translateTo } from '../src/translate.ts';
import { GptSovitsWorld } from '../src/world.ts';

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响断言 */ }
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

const log = { info: () => {}, warn: () => {} };
type TranslateLog = Parameters<typeof translateTo>[3];

interface Plan { text: string; lang: string; translated: boolean }
type PlanFn = (text: string, lang: string) => Promise<Plan>;

function makeWorld(mutate: (cfg: GptSovitsConfigSection) => void = () => {}): { w: GptSovitsWorld; cfg: GptSovitsConfigSection } {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  cfg.ttsEngine = 'local';
  cfg.localBackend = 'softvoice';
  cfg.autoStart = false;
  cfg.textLang = 'de';
  mutate(cfg);
  const dataDir = tempDir('translate-world-');
  const w = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir,
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'translation-runtimes'),
    modelsRoot: () => join(tmpdir(), 'translation-models'),
    persist: (patch) => { Object.assign(cfg, patch); },
    secret: () => '',
  });
  (w as unknown as { log: unknown }).log = log;
  return { w, cfg };
}

const planOf = (w: GptSovitsWorld): PlanFn =>
  (w as unknown as { prepareSpeechText: PlanFn }).prepareSpeechText.bind(w);

function mockFetch(reply: (body: { model?: string; messages: Array<{ role: string; content: string }> }, url: string) => string | null) {
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; messages: Array<{ role: string; content: string }> };
    const out = reply(body, url);
    if (out === null) return new Response('bad', { status: 500 });
    return new Response(JSON.stringify({ choices: [{ message: { content: out } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

describe('translateTo（10 种语音语言的非中文目标）', () => {
  it('翻译目标覆盖 en/ja/ko/de/fr/es/it/ru/pt，请求带上目标语言名与密钥', async () => {
    expect(TRANSLATE_LANGS).toEqual(['en', 'ja', 'ko', 'de', 'fr', 'es', 'it', 'ru', 'pt']);
    expect(isTranslateLang('zh')).toBe(false);
    const names: Record<string, string> = {
      en: 'English', ja: '日本語', ko: '한국어', de: 'Deutsch', fr: 'Français',
      es: 'Español', it: 'Italiano', ru: 'Русский', pt: 'Português',
    };
    const spy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ content: string }> };
      return new Response(JSON.stringify({ choices: [{ message: { content: `系统:${body.messages[0]!.content}` } }] }), { status: 200 });
    });
    vi.stubGlobal('fetch', spy);
    for (const lang of TRANSLATE_LANGS) {
      const out = await translateTo('你好', lang, { endpoint: 'https://tr.example/v1/', apiKey: 'k', model: 'm' }, log as unknown as TranslateLog);
      expect(out).toContain(`系统:你是语音合成前的翻译引擎。把用户输入翻译成${names[lang]}`);
    }
    expect(spy).toHaveBeenCalledTimes(9);
    const [url, init] = spy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://tr.example/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer k');
    const body = JSON.parse(String(init.body)) as { model: string; messages: Array<{ role: string; content: string }> };
    expect(body.model).toBe('m');
    expect(body.messages[1]).toEqual({ role: 'user', content: '你好' });
  });

  it('HTTP 错误或网络异常返回 null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad', { status: 500 })));
    expect(await translateTo('你好', 'de', { endpoint: 'https://tr.example/v1', apiKey: '', model: 'm' }, log as unknown as TranslateLog)).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect(await translateTo('你好', 'ru', { endpoint: 'https://tr.example/v1', apiKey: '', model: 'm' }, log as unknown as TranslateLog)).toBeNull();
  });
});

describe('World prepareSpeechText（10 语言翻译、缓存与回退）', () => {
  it('中文原文可翻译到 9 种目标语言，并返回目标语言与译文', async () => {
    const { w } = makeWorld((c) => { c.translateEndpoint = 'https://tr.example/v1'; c.translateModel = 'm'; });
    const spy = mockFetch((body) => `译文:${body.messages[0]!.content}:${body.messages[1]!.content}`);
    const plan = planOf(w);
    for (const lang of TRANSLATE_LANGS) {
      const out = await plan('你好', lang);
      expect(out.lang).toBe(lang);
      expect(out.translated).toBe(true);
      const name = lang === 'en' ? 'English' : lang === 'ja' ? '日本語' : lang === 'ko' ? '한국어' : lang === 'de' ? 'Deutsch' : lang === 'fr' ? 'Français' : lang === 'es' ? 'Español' : lang === 'it' ? 'Italiano' : lang === 'ru' ? 'Русский' : 'Português';
      expect(out.text).toContain(`翻译成${name}`);
      expect(out.text).toContain('你好');
    }
    expect(spy).toHaveBeenCalledTimes(9);
  });

  it('译文按目标语言+原文缓存（≤200 条 LRU）；改翻译配置后清空', async () => {
    const { w } = makeWorld((c) => { c.translateEndpoint = 'https://tr.example/v1'; c.translateModel = 'm'; });
    let n = 0;
    const spy = mockFetch(() => `out-${++n}`);
    const plan = planOf(w);
    expect(await plan('你好', 'de')).toEqual({ text: 'out-1', lang: 'de', translated: true });
    expect(await plan('你好', 'de')).toEqual({ text: 'out-1', lang: 'de', translated: true });
    expect(spy).toHaveBeenCalledTimes(1);
    const cache = (w as unknown as { translationCache: Map<string, string> }).translationCache;
    expect(cache.size).toBe(1);

    await w.invoke('voice', 'setConfigValue', ['worlds.gpt-sovits.translateModel', 'm2']);
    expect(cache.size).toBe(0);
    expect((await plan('你好', 'de')).text).toBe('out-2');

    cache.clear();
    for (let i = 0; i < 201; i++) await plan(`句子${i}`, 'de');
    expect(cache.size).toBe(200);
    expect(cache.has('de\n句子0')).toBe(false);
    expect(cache.has('de\n句子200')).toBe(true);
  });

  it('拉丁原文遇拉丁目标语言不重复翻译；ru 跳过西里尔原文；跨脚本正常翻译', async () => {
    const { w } = makeWorld((c) => { c.translateEndpoint = 'https://tr.example/v1'; c.translateModel = 'm'; });
    const spy = mockFetch(() => 'should-not-skip');
    const plan = planOf(w);
    expect(await plan('Hallo Welt', 'de')).toEqual({ text: 'Hallo Welt', lang: 'de', translated: false });
    expect(await plan('Bonjour tout le monde', 'fr')).toEqual({ text: 'Bonjour tout le monde', lang: 'fr', translated: false });
    expect(await plan('Hello there', 'en')).toEqual({ text: 'Hello there', lang: 'en', translated: false });
    expect(await plan('Привет мир', 'ru')).toEqual({ text: 'Привет мир', lang: 'ru', translated: false });
    expect(spy).not.toHaveBeenCalled();
    expect(await plan('Hello there', 'ru')).toEqual({ text: 'should-not-skip', lang: 'ru', translated: true });
    expect(await plan('Привет мир', 'de')).toEqual({ text: 'should-not-skip', lang: 'de', translated: true });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('未配置翻译模型或翻译失败时按原文语言回退（不支持的源语言用 auto）', async () => {
    const plain = makeWorld();
    expect(await planOf(plain.w)('你好', 'de')).toEqual({ text: '你好', lang: 'zh', translated: false });

    const failed = makeWorld((c) => { c.translateEndpoint = 'https://tr.example/v1'; c.translateModel = 'm'; });
    const spy = mockFetch(() => null);
    expect(await planOf(failed.w)('你好', 'de')).toEqual({ text: '你好', lang: 'zh', translated: false });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await planOf(failed.w)('你好', 'en')).toEqual({ text: '你好', lang: 'zh', translated: false });
    expect(await planOf(failed.w)('Привет мир', 'de')).toEqual({ text: 'Привет мир', lang: 'ru', translated: false });
    expect(await planOf(failed.w)('唔該晒', 'de')).toEqual({ text: '唔該晒', lang: 'auto', translated: false });

    const torch = makeWorld((c) => {
      c.localBackend = 'torch';
      c.textLang = 'en';
      c.translateEndpoint = 'https://tr.example/v1';
      c.translateModel = 'm';
    });
    expect(await planOf(torch.w)('你好', 'en')).toEqual({ text: '你好', lang: 'zh', translated: false });
    expect(await planOf(torch.w)('Привет мир', 'en')).toEqual({ text: 'Привет мир', lang: 'auto', translated: false });
  });
});
