import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OPENAI_VOICES,
  defaultCloudVoices,
  effectiveCloudVoiceId,
  effectiveCloudVoices,
  fetchCloudVoices,
  isOpenAiBase,
  parseVoiceList,
  voicesUrl,
} from '../src/cloud-voices.ts';
import { isBreezeBlueBase } from '../src/cloud.ts';

const KEY = 'sk-test-secret-123';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('内置默认音色', () => {
  it('只认 OpenAI 官方主机名', () => {
    expect(isOpenAiBase('https://api.openai.com/v1')).toBe(true);
    expect(isOpenAiBase(' https://api.openai.com/v1/ ')).toBe(true);
    expect(isOpenAiBase('https://api.openai.com.evil.test/v1')).toBe(false);
    expect(isOpenAiBase('https://example.com/v1')).toBe(false);
    expect(isOpenAiBase('')).toBe(false);
  });

  it('OpenAI 地址给 6 个官方音色，其他地址不给默认', () => {
    const voices = defaultCloudVoices('https://api.openai.com/v1');
    expect(voices.map((v) => v.id)).toEqual(['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer']);
    expect(voices).toHaveLength(OPENAI_VOICES.length);
    expect(defaultCloudVoices('https://tts.example.com/v1')).toEqual([]);
  });
});

describe('生效清单与选中项', () => {
  it('用户清单优先，单独选过的 id 会补进清单', () => {
    expect(effectiveCloudVoices([{ id: 'a', name: 'A' }], 'https://api.openai.com/v1', 'b')).toEqual([
      { id: 'a', name: 'A' },
      { id: 'b', name: 'b' },
    ]);
  });

  it('清单为空时用 OpenAI 默认，换选其他音色也不丢清单', () => {
    const ids = effectiveCloudVoices([], 'https://api.openai.com/v1', 'echo').map((v) => v.id);
    expect(ids).toEqual(['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer']);
  });

  it('第三方地址、清单为空时只显示选过的那个', () => {
    expect(effectiveCloudVoices([], 'https://tts.example.com/v1', 'x')).toEqual([{ id: 'x', name: 'x' }]);
    expect(effectiveCloudVoices([], 'https://tts.example.com/v1', '')).toEqual([]);
  });

  it('生效音色 id 缺省用清单第一个', () => {
    expect(effectiveCloudVoiceId('', [{ id: 'alloy', name: 'alloy' }])).toBe('alloy');
    expect(effectiveCloudVoiceId(' nova ', [{ id: 'alloy', name: 'alloy' }])).toBe('nova');
    expect(effectiveCloudVoiceId('', [])).toBe('');
  });

  it('保留清单里的自建/语种/官方标记', () => {
    expect(effectiveCloudVoices([
      { id: 'mine', name: '我的', personal: true, language: 'zh' },
      { id: 'gpt', name: '官方', official: true },
    ], 'https://api.openai.com/v1', 'mine')).toEqual([
      { id: 'mine', name: '我的', personal: true, language: 'zh' },
      { id: 'gpt', name: '官方', official: true },
    ]);
  });
});

describe('清单端点与解析', () => {
  it('自定义 / OpenAI 兼容从基址拼 /audio/voices，兼容已经写到 /audio/speech 的写法', () => {
    expect(voicesUrl('https://x.test/v1')).toBe('https://x.test/v1/audio/voices');
    expect(voicesUrl('https://x.test/v1/')).toBe('https://x.test/v1/audio/voices');
    expect(voicesUrl('https://x.test/v1', 'custom')).toBe('https://x.test/v1/audio/voices');
    expect(voicesUrl('https://x.test/v1/audio/speech', 'custom')).toBe('https://x.test/v1/audio/voices');
    expect(voicesUrl('https://x.test/v1/audio/voices', 'custom')).toBe('https://x.test/v1/audio/voices');
    expect(voicesUrl('https://kittaaudio.com/v1', 'kitta')).toBe('https://kittaaudio.com/v1/audio/voices');
    expect(() => voicesUrl('')).toThrow(/地址没填/);
  });

  it('OpenAI 官方没有清单端点，直接说清楚而不是去撞 404', () => {
    expect(() => voicesUrl('https://api.openai.com/v1')).toThrow(/没有音色清单端点/);
  });

  it('解析裸数组 / voices / data，并去重', () => {
    expect(parseVoiceList(['alloy', { voice_id: 'nova', display_name: 'Nova' }])).toEqual([
      { id: 'alloy', name: 'alloy' },
      { id: 'nova', name: 'Nova' },
    ]);
    expect(parseVoiceList({ voices: [{ id: 'echo', name: 'Echo' }, 'echo'] })).toEqual([{ id: 'echo', name: 'Echo' }]);
    expect(parseVoiceList({ data: [{ name: 'onyx' }] })).toEqual([{ id: 'onyx', name: 'onyx' }]);
    expect(parseVoiceList(null)).toEqual([]);
    expect(parseVoiceList({ nope: true })).toEqual([]);
  });

  it('默认不截断条数，并识别自建音色标记', () => {
    const many = parseVoiceList(Array.from({ length: 260 }, (_, i) => ({ id: `v${i}`, name: `V${i}` })));
    expect(many).toHaveLength(260);
    expect(parseVoiceList([{ voice_id: 'p1', name: 'P1', voice_type: 'personal' }])[0]).toEqual({ id: 'p1', name: 'P1', personal: true });
    expect(parseVoiceList([{ voice_id: 'p2', name: 'P2', voice_type: 'default' }])[0]?.personal).toBeUndefined();
    expect(parseVoiceList([{ voice_id: 'p3', name: 'P3', category: 'cloned' }])[0]?.personal).toBe(true);
    expect(parseVoiceList([{ voice_id: 'p4', name: 'P4', category: 'premade' }])[0]?.personal).toBeUndefined();
    expect(parseVoiceList([{ voice_id: 'p5', name: 'P5', custom: true }])[0]?.personal).toBe(true);
  });

  it('认 Breeze Blue 的 { voices: [{ voice_id, name }] } 结构', () => {
    const raw = {
      voices: [
        { voice_id: 'voc_xeh3w54cqvnp', name: 'Mia', language_code: 'en', gender: 'female' },
        { voice_id: 'voc_2', name: '晓晓', language_code: 'zh' },
        { voice_id: 'voc_xeh3w54cqvnp', name: '重复' },
      ],
      has_more: false,
      total: 3,
      page: 1,
      page_size: 50,
    };
    expect(parseVoiceList(raw)).toEqual([
      { id: 'voc_xeh3w54cqvnp', name: 'Mia', language: 'en' },
      { id: 'voc_2', name: '晓晓', language: 'zh' },
    ]);
  });

  it('Breeze Blue 的清单地址是 {base}/voices，不是 /audio/voices', () => {
    expect(isBreezeBlueBase('https://api.breeze.blue/v1')).toBe(true);
    expect(isBreezeBlueBase('https://api.breeze.blue.evil.test/v1')).toBe(false);
    expect(voicesUrl('https://api.breeze.blue/v1')).toBe('https://api.breeze.blue/v1/voices');
    expect(voicesUrl('https://api.breeze.blue/v1/text-to-speech/voc_1')).toBe('https://api.breeze.blue/v1/voices');
  });

  it('Azure 按区域拼 voices/list；ElevenLabs 是 {base}/voices；MiniMax 没有清单端点', () => {
    expect(voicesUrl('', 'azure', 'eastasia')).toBe('https://eastasia.tts.speech.microsoft.com/cognitiveservices/voices/list');
    expect(() => voicesUrl('', 'azure')).toThrow(/区域没填/);
    expect(voicesUrl('https://api.elevenlabs.io/v1', 'elevenlabs')).toBe('https://api.elevenlabs.io/v1/voices');
    expect(() => voicesUrl('https://api.minimax.cn/v1/t2a_v2', 'minimax')).toThrow(/没有音色清单端点/);
    for (const [base, id] of [
      ['https://openspeech.bytedance.com/api/v1/tts', 'volcengine'],
      ['https://api.xiaomimimo.com/v1', 'mimo'],
      ['https://api.fish.audio/v1', 'fish'],
    ] as const) {
      expect(() => voicesUrl(base, id)).toThrow(/没有音色清单端点/);
    }
  });

  it('认 Azure 的 ShortName / LocalName 结构', () => {
    expect(parseVoiceList([{ ShortName: 'zh-CN-XiaoxiaoNeural', LocalName: '晓晓', DisplayName: 'Xiaoxiao' }])).toEqual([
      { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓' },
    ]);
  });

  it('顺带取出语种字段（Breeze language_code / Azure Locale / ElevenLabs labels.language）', () => {
    expect(parseVoiceList([{ voice_id: 'a', name: 'A', language_code: 'zh' }])[0]?.language).toBe('zh');
    expect(parseVoiceList([{ ShortName: 'zh-CN-X', LocalName: 'X', Locale: 'zh-CN' }])[0]?.language).toBe('zh-CN');
    expect(parseVoiceList([{ voice_id: 'b', name: 'B', labels: { language: 'en' } }])[0]?.language).toBe('en');
    expect(parseVoiceList([{ voice_id: 'c', name: 'C' }])[0]?.language).toBeUndefined();
  });
});

describe('从服务商拉取', () => {
  it('带上 Bearer 密钥，解析成功后返回清单', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ voices: [{ voice_id: 'alloy', name: 'Alloy' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const voices = await fetchCloudVoices('https://tts.example.com/v1', KEY, 10_000);
    expect(voices).toEqual([{ id: 'alloy', name: 'Alloy' }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
  });

  it('Kitta Audio 从 /audio/voices 拉取，Bearer 鉴权，解析 voices[]', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ voices: [{ id: 'v1', name: '知夏' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const voices = await fetchCloudVoices('https://kittaaudio.com/v1', KEY, 10_000, 'kitta');
    expect(voices).toEqual([{ id: 'v1', name: '知夏' }]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://kittaaudio.com/v1/audio/voices');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
  });

  it('404 说明服务商没有这个端点，且不回显密钥', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
    await expect(fetchCloudVoices('https://tts.example.com/v1', KEY)).rejects.toThrow(/没有提供音色清单端点/);
    await expect(fetchCloudVoices('https://tts.example.com/v1', KEY)).rejects.not.toThrow(new RegExp(KEY));
  });

  it('401 归为鉴权问题', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`bad key ${KEY}`, { status: 401 })));
    let message = '';
    await fetchCloudVoices('https://tts.example.com/v1', KEY).catch((err: Error) => { message = err.message; });
    expect(message).toMatch(/拒绝鉴权/);
    expect(message).not.toContain(KEY);
  });

  it('网络错误里的密钥会被脱敏', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error(`connect failed with ${KEY}`); }));
    let message = '';
    await fetchCloudVoices('https://tts.example.com/v1', KEY).catch((err: Error) => { message = err.message; });
    expect(message).toMatch(/拉取音色清单失败/);
    expect(message).not.toContain(KEY);
  });

  it('Breeze Blue 用 xi-api-key 拉 /v1/voices：自建音色 + 默认目录第一页', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const type = new URL(url).searchParams.get('voice_type');
      return new Response(JSON.stringify({
        voices: type === 'personal'
          ? [{ voice_id: 'voc_xeh3w54cqvnp', name: 'Mia', voice_type: 'personal' }]
          : [{ voice_id: 'voc_default', name: 'Default', voice_type: 'default' }],
        has_more: false,
        total: 1,
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const voices = await fetchCloudVoices('https://api.breeze.blue/v1', KEY, 10_000);
    expect(voices).toEqual([
      { id: 'voc_xeh3w54cqvnp', name: 'Mia', personal: true },
      { id: 'voc_default', name: 'Default' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url1, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url1).toBe('https://api.breeze.blue/v1/voices?voice_type=personal&page_size=100&page=1');
    expect((fetchMock.mock.calls[1] as unknown as [string])[0]).toBe('https://api.breeze.blue/v1/voices?voice_type=default&page_size=100&page=1');
    const headers = init.headers as Record<string, string>;
    expect(headers['xi-api-key']).toBe(KEY);
    expect(headers.authorization).toBeUndefined();
  });

  it('Breeze 翻完自建音色的所有页，默认目录只取第一页（不翻上万条），自建排最前', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const p = new URL(url).searchParams;
      if (p.get('voice_type') === 'personal') {
        return new Response(JSON.stringify(p.get('page') === '1'
          ? { voices: [{ voice_id: 'mine_1', name: '我的满满', voice_type: 'personal' }], has_more: true, total: 2 }
          : { voices: [{ voice_id: 'mine_2', name: '我的第二把', voice_type: 'personal' }], has_more: false, total: 2 }), { status: 200 });
      }
      return new Response(JSON.stringify({
        voices: [
          { voice_id: 'default_1', name: '目录音色一', voice_type: 'default' },
          { voice_id: 'default_2', name: '目录音色二', voice_type: 'default' },
        ],
        has_more: true,
        total: 14148,
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const voices = await fetchCloudVoices('https://api.breeze.blue/v1', KEY, 10_000, 'breeze');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map((c) => (c as unknown as [string])[0])).toEqual([
      'https://api.breeze.blue/v1/voices?voice_type=personal&page_size=100&page=1',
      'https://api.breeze.blue/v1/voices?voice_type=personal&page_size=100&page=2',
      'https://api.breeze.blue/v1/voices?voice_type=default&page_size=100&page=1',
    ]);
    expect(voices.map((v) => v.id)).toEqual(['mine_1', 'mine_2', 'default_1', 'default_2']);
    expect(voices[0]?.personal).toBe(true);
    expect(voices[2]?.personal).toBeUndefined();
  });

  it('清单不再截断到 50 条', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      voices: Array.from({ length: 137 }, (_, i) => ({ voice_id: `v${i}`, name: `Voice ${i}` })),
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const voices = await fetchCloudVoices('https://tts.example.com/v1', KEY, 10_000, 'custom');
    expect(voices).toHaveLength(137);
    expect(voices.at(-1)?.id).toBe('v136');
  });

  it('ElevenLabs 的用户音色按 category 标为 personal 并排前', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      voices: [
        { voice_id: 'premade_1', name: 'George', category: 'premade' },
        { voice_id: 'mine_1', name: '我的克隆', category: 'cloned' },
        { voice_id: 'mine_2', name: '我的生成', category: 'generated' },
        { voice_id: 'pro_1', name: '专业音色', category: 'professional' },
      ],
    }), { status: 200 })));
    const voices = await fetchCloudVoices('https://api.elevenlabs.io/v1', KEY, 10_000, 'elevenlabs');
    expect(voices.map((v) => v.id)).toEqual(['mine_1', 'mine_2', 'pro_1', 'premade_1']);
    expect(voices.filter((v) => v.personal).map((v) => v.id)).toEqual(['mine_1', 'mine_2', 'pro_1']);
  });

  it('没有密钥就不发请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchCloudVoices('https://tts.example.com/v1', '')).rejects.toThrow(/密钥还没设置/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('响应体读取超时不会一直挂起', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const signal = init?.signal;
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"voices":['));
            signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true });
          },
        }), { status: 200 });
      }));
      const p = fetchCloudVoices('https://tts.example.com/v1', KEY, 5000);
      const assertion = expect(p).rejects.toThrow(/拉取音色清单超时/);
      await vi.advanceTimersByTimeAsync(5000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('Azure 用 Ocp-Apim-Subscription-Key 拉区域清单', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([
      { ShortName: 'zh-CN-XiaoxiaoNeural', LocalName: '晓晓' },
    ]), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const voices = await fetchCloudVoices('', KEY, 10_000, 'azure', 'eastasia');
    expect(voices).toEqual([{ id: 'zh-CN-XiaoxiaoNeural', name: '晓晓' }]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://eastasia.tts.speech.microsoft.com/cognitiveservices/voices/list');
    const headers = init.headers as Record<string, string>;
    expect(headers['Ocp-Apim-Subscription-Key']).toBe(KEY);
    expect(headers.authorization).toBeUndefined();
  });

  it('ElevenLabs 用 xi-api-key 拉 {base}/voices', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      voices: [{ voice_id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const voices = await fetchCloudVoices('https://api.elevenlabs.io/v1', KEY, 10_000, 'elevenlabs');
    expect(voices).toEqual([{ id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George' }]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.elevenlabs.io/v1/voices');
    const headers = init.headers as Record<string, string>;
    expect(headers['xi-api-key']).toBe(KEY);
    expect(headers.authorization).toBeUndefined();
  });

  it('Breeze 用服务端 search 按音色名直接命中：不带语种、不翻页、自建排最前', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      voices: [
        { voice_id: 'v1', name: 'Calm Narrator', language_code: 'zh' },
        { voice_id: 'v2', name: '我的满满', voice_type: 'personal', language_code: 'zh' },
      ],
      has_more: true,
      total: 50,
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const voices = await fetchCloudVoices('https://api.breeze.blue/v1', KEY, 10_000, 'breeze', '', {
      keyword: '满满',
    });
    expect(voices.map((v) => v.id)).toEqual(['v2', 'v1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[0];
    const p = new URL(url).searchParams;
    expect(p.get('search')).toBe('满满');
    expect(p.get('page_size')).toBe('100');
    expect(p.get('page')).toBe('1');
    expect(p.has('voice_type')).toBe(false);
    expect(p.has('language_code')).toBe(false);
  });

  it('拉取不再按语种过滤：各语种音色都保留，也不发 language_code', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      voices: [
        { voice_id: 'a', name: 'A', language_code: 'zh' },
        { voice_id: 'b', name: 'B', language_code: 'en' },
        { voice_id: 'c', name: 'C' },
        { voice_id: 'd', name: 'D', language_code: 'zh-CN' },
      ],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const voices = await fetchCloudVoices('https://tts.example.com/v1', KEY, 10_000, 'custom');
    expect(voices.map((v) => v.id)).toEqual(['a', 'b', 'c', 'd']);
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[0]).toBe('https://tts.example.com/v1/audio/voices');
  });

  it('本地关键词真正过滤：只保留名称/id 命中的音色（不区分大小写）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      voices: [
        { voice_id: 'x1', name: 'Bright' },
        { voice_id: 'calm_2', name: 'Second' },
        { voice_id: 'x3', name: 'CALM Narrator' },
        { voice_id: '满满', name: '我的满满' },
      ],
    }), { status: 200 })));
    const voices = await fetchCloudVoices('https://tts.example.com/v1', KEY, 10_000, 'custom', '', { keyword: 'calm' });
    expect(voices.map((v) => v.id)).toEqual(['calm_2', 'x3']);
    const zh = await fetchCloudVoices('https://tts.example.com/v1', KEY, 10_000, 'custom', '', { keyword: '满满' });
    expect(zh.map((v) => v.id)).toEqual(['满满']);
  });

  it('关键词留空时保持返回顺序', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      voices: [{ voice_id: 'b' }, { voice_id: 'a' }],
    }), { status: 200 })));
    const voices = await fetchCloudVoices('https://tts.example.com/v1', KEY, 10_000, 'custom', '', { keyword: '  ' });
    expect(voices.map((v) => v.id)).toEqual(['b', 'a']);
  });
});
