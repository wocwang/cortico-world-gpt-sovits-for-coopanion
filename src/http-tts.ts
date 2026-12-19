/**
 * 给其他插件取音频用的本地 HTTP 接口。cortico-world-qq-final 这类插件自己合成语音，
 * 把它的「语音模型网址」指到这里即可用本插件当前的声音：我们合成（不本机播放）后把 WAV 交回去。
 * 兼容两种形状：OpenAI 的 `POST /audio/speech`（local / custom 供应商，base 可带 `/v1`）
 * 与 VoxCPM 的 `GET /health` + `POST /tts`（voxcpm 供应商）。
 * 只监听回环地址；配了 token 时要求 `Authorization: Bearer` 或 `?token=`。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Logger } from 'cortico/core/types.ts';
import { parseSpeechLang, parseWavHeader, type SpeechLang } from './synth.ts';

/**
 * 合成结果：音频本体，外加可选的计时。调用方（#7 的需求方）想知道「首块就绪用了多久」与
 * 「这句有多长」，好让气泡按真实时长收尾——这两个数就放在响应头里。
 */
export interface SynthResult {
  wav: Buffer;
  /** 从收到请求到第一块音频就绪，用了多少毫秒。 */
  firstMs?: number;
  /** 整句合成完用了多少毫秒。 */
  totalMs?: number;
}

/** WAV 的实际时长（毫秒）；不是 WAV 头返回 null。 */
export function wavDurationMs(wav: Buffer): number | null {
  const head = parseWavHeader(wav);
  if (!head) return null;
  const bytes = wav.length - head.dataStart;
  if (bytes <= 0) return null;
  return (bytes / (head.sampleRate * head.channels * 2)) * 1000;
}

/** 一次合成请求；`voice` 是调用方点名的音色（预设 id 或自定义音色名），空为插件当前音色。 */
export interface TtsJob {
  text: string;
  voice?: string;
  /** VoxCPM 形状里的 `voice_desc`：只在能匹配已知音色时采用，认不出不算调用方点名。 */
  voiceHint?: string;
  /** 显式情绪（id 或名字）：只在点名的音色属于它时才用；qq-final 用它固定一个情绪。 */
  emotion?: string;
  /** 单句语言覆盖（zh/ja/en/yue/ko/auto）；不传沿用全局语音语言。 */
  lang?: SpeechLang;
  speed?: number;
  seed?: number;
}

export interface HttpTtsDeps {
  /** 合成一句，不播放；失败抛错（回 502）。 */
  synthesize: (job: TtsJob, signal: AbortSignal) => Promise<Buffer | SynthResult>;
  /**
   * 把一句歌词交给唱歌插件（DiffSinger）。不提供时带唱标记的正文照普通语音念。
   * 失败抛错即可，这里会退回普通语音，不影响调用方。
   */
  sing?: (lyrics: string, signal: AbortSignal) => Promise<Buffer>;
  /**
   * 出口后处理（如 RVC 变声）。契约：失败必须原样返回入参，不许抛——
   * 这里再兜一层，抛了也按原音频发出去。
   */
  post?: (wav: Buffer) => Promise<Buffer>;
  /** 此刻能不能接活（服务就绪，或休眠但能自己拉起来）。 */
  ready: () => boolean;
  /** 不能接活时的状态说明，用作 503 文案。 */
  stateText: () => string;
  log: Logger;
}

export interface HttpTtsHandle {
  /** 实际监听的端口（配 0 时由系统分配）。 */
  port: number;
  close: () => Promise<void>;
}

/** 单次合成上限；本地推理慢，给足时间。 */
const SYNTH_TIMEOUT_MS = 120_000;
/** 唱一句的上限：CPU 上多段扩散比 TTS 慢，给得更宽。 */
const SING_TIMEOUT_MS = 180_000;
/** 请求体上限：就一句台词，64 KB 足够。 */
const BODY_MAX = 64 * 1024;
/**
 * 点歌标记：正文以 `【唱】`（或 `[唱]` / `[sing]`）开头时，这句不当台词念，交给唱歌插件唱。
 * 调用方（QQ 的语音通道）只传一句正文，所以标记必须在最前面。
 */
export const SING_MARK = /^\s*[【\[]\s*(?:唱|sing)\s*[】\]]\s*/i;

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on('data', (b: Buffer) => {
      size += b.length;
      if (size > BODY_MAX) { reject(new Error('body too large')); req.destroy(); return; }
      parts.push(b);
    });
    req.on('end', () => {
      try {
        resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown> : {});
      } catch {
        reject(new Error('body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** 起接口；`port` 为 0 时由系统分配。 */
export function startHttpTts(opts: { port: number; token?: string; deps: HttpTtsDeps }): Promise<HttpTtsHandle> {
  const { deps } = opts;
  const token = opts.token?.trim() ?? '';
  // 串行：一次合成一句，别把 GPU 打满。
  let tail: Promise<unknown> = Promise.resolve();
  const run = <T>(job: () => Promise<T>): Promise<T> => {
    const next = tail.then(job, job);
    tail = next.catch(() => undefined);
    return next;
  };
  const send = (res: ServerResponse, code: number, body: Buffer | string, type: string, extra?: Record<string, string>): void => {
    res.writeHead(code, { 'content-type': type, 'content-length': Buffer.byteLength(body), ...(extra ?? {}) });
    res.end(body);
  };
  const json = (res: ServerResponse, code: number, obj: unknown): void =>
    send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8');

  const authorized = (req: IncomingMessage, url: URL): boolean => {
    if (!token) return true;
    if ((req.headers.authorization ?? '') === `Bearer ${token}`) return true;
    return url.searchParams.get('token') === token;
  };

  const synthesize = async (res: ServerResponse, path: string, body: Record<string, unknown>, url: URL): Promise<void> => {
    const said = text(body.input) ?? text(body.text); // OpenAI 用 input，VoxCPM 用 text
    if (!said) { json(res, 400, { error: 'missing text' }); return; }
    // 点歌：正文以 `【唱】` 开头时交给唱歌插件。唱歌不依赖本插件的 TTS 是否已加载，
    // 所以这一段放在 ready() 检查之前；唱不出来才退回普通语音。
    const mark = SING_MARK.exec(said);
    const lyrics = mark ? said.slice(mark[0].length).trim() : '';
    if (lyrics && deps.sing) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), SING_TIMEOUT_MS);
      const at = Date.now();
      try {
        const wav = await run(() => deps.sing!(lyrics, ctrl.signal));
        deps.log.info('HTTP 语音接口唱完', { path, chars: [...lyrics].length, bytes: wav.length, ms: Date.now() - at });
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length, 'x-sovits-sing': '1' });
        res.end(wav);
        return;
      } catch (err) {
        deps.log.warn('点歌没唱成，这句改用普通语音念', { err: err instanceof Error ? err.message : String(err), lyrics });
      } finally {
        clearTimeout(timer);
      }
    }
    // 标记后面没写歌词，或没有唱歌插件：把标记去掉，按普通台词语气念出来。
    const spoken = mark ? said.slice(mark[0].length).trim() : said;
    if (!spoken) { json(res, 400, { error: 'nothing to sing after the 【唱】 mark' }); return; }
    if (!deps.ready()) { json(res, 503, { error: `voice not ready: ${deps.stateText()}` }); return; }
    const hint = text(body.voice_desc);
    // 单句语言：JSON body 或 query 都认；非法值按没传处理并记一条警告，沿用全局设置。
    const rawLang = body.lang ?? url.searchParams.get('lang') ?? undefined;
    const lang = parseSpeechLang(rawLang);
    if (rawLang !== undefined && rawLang !== null && String(rawLang).trim() !== '' && !lang) {
      deps.log.warn('HTTP 语音接口的 lang 非法，按未传处理（沿用全局语音语言）', { lang: String(rawLang) });
    }
    const job: TtsJob = {
      text: spoken,
      voice: text(body.voice),
      ...(hint ? { voiceHint: hint } : {}),
      // 兼容两种形状：JSON body（qq-final 的「TTS 额外参数」）与 query。
      emotion: text(body.emotion) ?? text(url.searchParams.get('emotion')),
      ...(lang ? { lang } : {}),
      speed: num(body.speed) ?? num(body.speed_factor),
      seed: num(body.seed),
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SYNTH_TIMEOUT_MS);
    const at = Date.now();
    try {
      const raw = await run(() => deps.synthesize(job, ctrl.signal));
      const result = Buffer.isBuffer(raw) ? { wav: raw } : raw;
      let out = result.wav;
      if (deps.post) {
        try {
          out = await deps.post(result.wav);
        } catch {
          out = result.wav;
        }
      }
      deps.log.info('HTTP 语音接口合成完', { path, chars: [...spoken].length, voice: job.voice ?? '', ms: Date.now() - at });
      // 计时与时长给调用方（#7）：气泡可以按真实时长收尾，也知道首块要等多久。
      const headers: Record<string, string> = {};
      if (typeof result.firstMs === 'number') headers['x-sovits-first-chunk-ms'] = String(Math.round(result.firstMs));
      if (typeof result.totalMs === 'number') headers['x-sovits-synthesis-ms'] = String(Math.round(result.totalMs));
      const duration = wavDurationMs(out);
      if (duration !== null) headers['x-sovits-duration-ms'] = String(Math.round(duration));
      send(res, 200, out, 'audio/wav', headers);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      deps.log.warn('HTTP 语音接口合成失败', { path, err: why });
      json(res, 502, { error: why });
    } finally {
      clearTimeout(timer);
    }
  };

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!authorized(req, url)) { json(res, 401, { error: 'bad token' }); return; }
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/healthz')) {
      json(res, 200, { ready: deps.ready(), state: deps.stateText() });
      return;
    }
    // OpenAI 兼容客户端（qq-final / QQ-ProMAX 的 local 供应商等）会先探 /models 判断服务活着。
    if (req.method === 'GET' && /\/models\/?$/.test(url.pathname)) {
      json(res, 200, { object: 'list', data: [{ id: 'gpt-sovits', object: 'model', created: 0, owned_by: 'coopanion' }] });
      return;
    }
    // VoxCPM 的 /tts 与 OpenAI 的 /audio/speech（调用方的 base 可能带 /v1）。
    const synthesizing = url.pathname === '/tts' || /\/audio\/speech\/?$/.test(url.pathname);
    if (req.method === 'POST' && synthesizing) {
      void readJson(req)
        .then((body) => synthesize(res, url.pathname, body, url))
        .catch((err: unknown) => { json(res, 400, { error: err instanceof Error ? err.message : String(err) }); });
      return;
    }
    json(res, 404, { error: `no such route: ${req.method} ${url.pathname}` });
  };

  return new Promise((resolve, reject) => {
    const server: Server = createServer(handler);
    server.on('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : opts.port;
      deps.log.info('HTTP 语音接口已就绪', { port, auth: !!token });
      resolve({
        port,
        close: () => new Promise<void>((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}
