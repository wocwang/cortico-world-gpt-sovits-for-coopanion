/**
 * api_v2 `/tts` 的流式客户端。流式回应先是一段 WAV 头(长度字段不可信),之后是单声道 PCM16 裸数据;
 * 这里只读头里的采样率，按到达顺序吐出偶数字节对齐的 PCM 块。
 */

/**
 * 支持的语音语言；全局 `auto` 由插件按行判断（明确混排时原样透传给上游逐段识别），
 * `yue` 是粤语（直接照读，不翻译）；`de/fr/es/it/ru/pt` 仅 SoftVoice（轻核语音）可用。
 */
export type SpeechLang = 'auto' | 'zh' | 'yue' | 'en' | 'ja' | 'ko' | 'de' | 'fr' | 'es' | 'it' | 'ru' | 'pt';

/** 参考音频台本的语言（不支持 `auto`，由调用方先判断好）。 */
export type PromptLang = Exclude<SpeechLang, 'auto'>;

/** 工具 / HTTP 接口上可用的单句语言取值。 */
export const SPEECH_LANGS: readonly SpeechLang[] = ['auto', 'zh', 'yue', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'it', 'ru', 'pt'];

/** 校验外部传入的 `lang`：认得出就返回标准值，非法值返回 undefined（调用方按没传处理）。 */
export function parseSpeechLang(value: unknown): SpeechLang | undefined {
  if (typeof value !== 'string') return undefined;
  const lang = value.trim().toLowerCase();
  return (SPEECH_LANGS as readonly string[]).includes(lang) ? lang as SpeechLang : undefined;
}

export interface SynthRequest {
  text: string;
  refAudio: string;
  refText: string;
  speed: number;
  /** 采样种子；`-1`(或不填)每次重新采样，`>= 0` 固定。 */
  seed?: number;
  /** 合成文本的语言，默认 `auto`。 */
  textLang?: SpeechLang;
  /** 参考台本的语言，默认 `auto`。 */
  promptLang?: PromptLang;
  /** 覆盖切句方法（默认 cut2）；ROCm 档用 cut0 整句一次合成。 */
  splitMethod?: string;
  /** 覆盖流式模式（默认 3）；ROCm 档用 0（整句返回）。 */
  streamingMode?: number;
}

export interface PcmChunk {
  sampleRate: number;
  pcm: Buffer;
  /** SoftVoice 整句缓存命中标记（其他引擎不填）。 */
  cacheHit?: boolean;
}

/** 头至少要读到 `data` 块的起点;api_v2 的头是标准 44 字节。 */
const WAV_HEADER_MIN = 44;

/** 从 RIFF 头里取采样率与 `data` 块起点;不是 WAV 头返回 null。 */
export function parseWavHeader(buf: Buffer): { sampleRate: number; channels: number; dataStart: number } | null {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let at = 12;
  let sampleRate = 0, channels = 0;
  while (at + 8 <= buf.length) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 16 <= buf.length) {
      channels = buf.readUInt16LE(at + 10);
      sampleRate = buf.readUInt32LE(at + 12);
    }
    if (id === 'data') return sampleRate > 0 ? { sampleRate, channels, dataStart: at + 8 } : null;
    at += 8 + size + (size & 1);
  }
  return null;
}

/**
 * 把字节流拆成 PCM 块。头没收齐前缓存;之后每块留下奇数尾字节给下一块，保证样本不被拆开。
 */
export async function* pcmChunks(body: AsyncIterable<Uint8Array>): AsyncGenerator<PcmChunk> {
  let pending = Buffer.alloc(0);
  let sampleRate = 0;
  for await (const part of body) {
    pending = pending.length ? Buffer.concat([pending, Buffer.from(part)]) : Buffer.from(part);
    if (!sampleRate) {
      if (pending.length < WAV_HEADER_MIN) continue;
      const head = parseWavHeader(pending);
      if (!head) throw new Error('GPT-SoVITS 回应不是 WAV 流');
      if (head.channels !== 1) throw new Error(`GPT-SoVITS 回应是 ${head.channels} 声道，只支持单声道`);
      sampleRate = head.sampleRate;
      pending = pending.subarray(head.dataStart);
    }
    const even = pending.length - (pending.length & 1);
    if (even > 0) {
      yield { sampleRate, pcm: Buffer.from(pending.subarray(0, even)) };
      pending = pending.subarray(even);
    }
  }
}

/** api_v2 的流式档：3 首包最快。 */
export const STREAMING_MODE = 3;

/**
 * 实际发出去的 `streaming_mode`：ROCm 档本来就要整句返回；用户关掉流式输出时同样用 0，
 * 首音会推迟到整句合成完。默认仍是 3。
 */
export function streamingModeFor(streamingOff: boolean | undefined, nonStreamingTier: boolean): number {
  return streamingOff === true || nonStreamingTier ? 0 : STREAMING_MODE;
}

/**
 * 连接被服务端断开时 undici 抛的错：`terminated`、socket hang up、ECONNRESET。
 * 这类错重发一次通常就好——上一句的 keep-alive 连接被服务端关掉了，或者服务端在切段时重启了 worker。
 * 它和「服务端返回 400 tts failed」是两回事，后者重发也不会好。
 */
export function isConnectionDrop(message: string): boolean {
  return /terminated|socket hang up|ECONNRESET|other side closed|EPIPE/i.test(message);
}

/**
 * 让正在跑的服务换成另一组权重：`/set_gpt_weights` 与 `/set_sovits_weights` 都是 GET 加
 * `weights_path` 查询参数，成功回 `{"message":"success"}`。换权重不必重启进程，也不影响已建立的连接。
 *
 * 两个接口分别加载 s1 与 s2：任一个失败都抛出(失败的那个带服务端 `Exception`)，由调用方决定回滚。
 */
export async function switchWeights(baseUrl: string, target: { gpt: string; sovits: string }, signal?: AbortSignal): Promise<void> {
  for (const [endpoint, path] of [['set_gpt_weights', target.gpt], ['set_sovits_weights', target.sovits]] as const) {
    const url = new URL(`/${endpoint}`, baseUrl);
    url.searchParams.set('weights_path', path);
    const res = await fetch(url, { method: 'GET', signal });
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch { /* 没有回应体就算了 */ }
    if (!res.ok) {
      let said = '';
      try {
        const j = JSON.parse(detail) as { message?: string; Exception?: string };
        said = [j.message, j.Exception].filter(Boolean).join(': ');
      } catch { /* 不是 JSON 就带原文 */ }
      throw new Error(`${endpoint} 失败：${said || detail || `HTTP ${res.status}`}`);
    }
  }
}

/**
 * `/tts` 的请求体。`seed` 只在固定种子(>= 0)时才发，不填时由 api_v2 用它的默认值(-1，每次重新采样)。
 * `text_lang` 决定合成语言：`auto` 逐段识别，`zh` 则非英文段一律按中文读。
 */
export function ttsBody(req: SynthRequest): Record<string, unknown> {
  return {
    text: req.text,
    text_lang: req.textLang ?? 'auto',
    ref_audio_path: req.refAudio,
    prompt_text: req.refText,
    prompt_lang: req.promptLang ?? 'auto',
    // 不能用 cut5（逐标点切）：2–4 字的碎片（如「晚安，」）会被 api_v2 当无效片段跳过，
    // 整段声音直接消失（issue #11，实测 cut2/cut4/cut0 都不丢）。cut2 按 50 字凑句，
    // 既不会切出超短碎片，长台词也仍会分块。
    text_split_method: req.splitMethod ?? 'cut2',
    // api_v2 在切开的每段之间插默认 0.3 s 静音；按标点切分时这会让逗号处听起来一顿一顿的。
    // 0.1 s 够分清句读，又不会每处标点都拖半秒（实测同一句标点处停顿从 0.48–0.60 s 降到 0.36–0.46 s）。
    fragment_interval: 0.1,
    batch_size: 1,
    speed_factor: req.speed,
    media_type: 'wav',
    streaming_mode: req.streamingMode ?? STREAMING_MODE,
    parallel_infer: false,
    ...(typeof req.seed === 'number' && req.seed >= 0 ? { seed: req.seed } : {}),
  };
}

/** 发一句合成请求，按到达顺序吐出 PCM 块;HTTP 失败时抛出带服务端消息的错误。 */
export async function* synthesize(baseUrl: string, req: SynthRequest, signal?: AbortSignal): AsyncGenerator<PcmChunk> {
  const res = await fetch(new URL('/tts', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal,
    body: JSON.stringify(ttsBody(req)),
  });
  if (!res.ok || !res.body) {
    let message = `HTTP ${res.status}`;
    try {
      const j = await res.json() as { message?: string; Exception?: string };
      message = [j.message, j.Exception].filter(Boolean).join(': ') || message;
    } catch { /* body was not JSON */ }
    throw new Error(message);
  }
  yield* pcmChunks(res.body as unknown as AsyncIterable<Uint8Array>);
}
