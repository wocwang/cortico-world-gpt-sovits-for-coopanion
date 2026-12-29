/**
 * 云端语音：按所选厂商拼请求，统一归一成 WAV 字节。
 * - 自定义 / OpenAI：`POST {base}/audio/speech`（`Bearer`）
 * - Breeze Blue：`POST {base}/text-to-speech/{voice}`（`xi-api-key`）
 * - Azure：`POST https://{region}.tts.speech.microsoft.com/cognitiveservices/v1`（SSML）
 * - MiniMax：`POST {base}/t2a_v2`（`Bearer`，返回 hex，声明的格式是 wav）
 * - ElevenLabs：`POST {base}/text-to-speech/{voice}?output_format=wav_24000`（`xi-api-key`）
 *
 * 只做「文本 → WAV 字节」这一件事：不播放、不写盘、不发 QQ。返回的 PCM 交给现有播放器，
 * WAV 交给 9880 / 附件句柄，所以 RVC、`[blob …]`、QQ 都不需要知道声音是不是云端来的。
 *
 * 只接受 WAV：请求里一律先向厂商索取 WAV（response_format / format / output_format）。
 * Node 没有解码器，也不引 ffmpeg：回 mp3 / ogg 就明确报错，不静默降级。
 */
import { randomUUID } from 'node:crypto';
import { BREEZE_ZH_EN_MODELS, isVolcengineV3Cluster, resolveCloudProvider, type CloudProviderSpec } from './cloud-providers.ts';
import { parseWavHeader } from './synth.ts';
import { wavBytes } from './wav.ts';

export type CloudErrorKind = 'config' | 'auth' | 'quota' | 'rate' | 'network' | 'timeout' | 'bad-audio' | 'failed';

export class CloudError extends Error {
  constructor(message: string, readonly kind: CloudErrorKind) {
    super(message);
    this.name = 'CloudError';
  }
}

export interface CloudOptions {
  baseUrl: string;
  model: string;
  voice: string;
  speed: number;
  timeoutMs: number;
  key: string;
  /** 合成语言（`zh` / `en` / …）；只给需要它的服务商（Breeze Blue）用，其余忽略。 */
  language?: string;
  /** 表演指令（Breeze Blue 的 `instructions`）；只给 Breeze 用，其余厂商忽略。 */
  instructions?: string;
  /** 服务商 id；留空时按地址推断（Breeze / OpenAI / 自定义），与旧配置一致。 */
  provider?: string;
  /** Azure 区域（如 `eastus`）；只有 Azure 用。 */
  region?: string;
  /** MiniMax 的 GroupId（可选）。 */
  groupId?: string;
  /** 火山引擎的应用 ID（app.appid）。 */
  appId?: string;
  /** 火山引擎的集群：系统音色 volcano_tts，自己复刻的音色 volcano_icl。 */
  cluster?: string;
}

export interface CloudAudio {
  /** 完整 WAV（RIFF 头 + data），可直接交出去。 */
  wav: Buffer;
  /** 去掉头之后的单声道 PCM16。 */
  pcm: Buffer;
  sampleRate: number;
  ms: number;
}

/** 把密钥从任何错误文本里抹掉：厂商回显、URL 参数、异常 message 都可能带。 */
export function redact(text: string, key: string): string {
  if (!key) return text;
  return text.split(key).join('[redacted]');
}

/** `https://api.openai.com/v1` → `.../v1/audio/speech`；已经写到端点的就原样用。 */
export function speechUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new CloudError('云端地址没填（要填到 /v1 这一层）', 'config');
  return /\/audio\/speech$/.test(base) ? base : `${base}/audio/speech`;
}

/**
 * Breeze Blue 的开发者 API（`https://api.breeze.blue/v1`）不是 OpenAI 兼容协议：
 * 鉴权是 `xi-api-key`，合成是 `POST /text-to-speech/{voice_id}`，音色清单是 `GET /voices`。
 * 只认官方主机名，避免把第三方镜像当成它。
 */
export function isBreezeBlueBase(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    return host === 'api.breeze.blue' || host.endsWith('.breeze.blue');
  } catch {
    return false;
  }
}

/** `https://api.breeze.blue/v1` → `.../v1/text-to-speech/<voice>`；已经写到端点的原样用。 */
export function breezeSpeechUrl(baseUrl: string, voice: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new CloudError('云端地址没填（要填到 /v1 这一层）', 'config');
  if (/\/text-to-speech\/[^/]+$/i.test(base)) return base;
  return `${base}/text-to-speech/${encodeURIComponent(voice.trim())}`;
}

/** Azure 只按区域拼主机：`eastus` → `https://eastus.tts.speech.microsoft.com/cognitiveservices/v1`。 */
export function azureSpeechUrl(region: string): string {
  const clean = region.trim().toLowerCase();
  if (!clean) throw new CloudError('Azure 区域没填（如 eastus、eastasia）', 'config');
  if (!/^[a-z0-9]+$/.test(clean)) throw new CloudError(`Azure 区域格式不对：${clean}（只允许小写字母和数字）`, 'config');
  return `https://${clean}.tts.speech.microsoft.com/cognitiveservices/v1`;
}

/** `https://api.minimax.cn/v1` → `.../v1/t2a_v2`；已经写到 `/t2a_v2` 的原样用。 */
export function minimaxSpeechUrl(baseUrl: string, groupId = ''): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new CloudError('云端地址没填（MiniMax 默认 https://api.minimax.cn/v1/t2a_v2）', 'config');
  const url = /\/t2a_v2$/i.test(base) ? base : `${base}/t2a_v2`;
  const group = groupId.trim();
  return group ? `${url}?GroupId=${encodeURIComponent(group)}` : url;
}

/** `https://api.elevenlabs.io/v1` → `.../v1/text-to-speech/<voice>`；已写到端点的原样用。 */
export function elevenLabsSpeechUrl(baseUrl: string, voice: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new CloudError('云端地址没填（要填到 /v1 这一层）', 'config');
  if (/\/text-to-speech\/[^/]+$/i.test(base)) return base;
  return `${base}/text-to-speech/${encodeURIComponent(voice.trim())}`;
}

/**
 * 火山引擎 V3（HTTP Chunked 单向流式）依据官方文档 2025-11-27 版：
 * - 端点 `https://openspeech.bytedance.com/api/v3/tts/unidirectional`；
 *   新版控制台只要求 `X-Api-Key` + `X-Api-Resource-Id`，旧版是 `X-Api-App-Id` + `X-Api-Access-Key`。
 * - `seed-tts-2.0` = 豆包语音合成大模型 2.0 音色；`seed-icl-2.0` = 声音复刻大模型 2.0 音色。
 * - `audio_params.format` 取 `pcm`（流式传 wav 会重复带 header），`speech_rate` 范围 [-50,100]，
 *   100 = 2.0 倍速，-50 = 0.5 倍速。
 * - 响应是逐行 NDJSON：音频行 `code=0`、`data` 为 base64，结束行 `code=20000000`。
 * 文档里旧版控制台是 X-Api-App-Id + X-Api-Access-Key，新版控制台只要 X-Api-Key；
 * issue 只列 X-Api-Key / X-Api-App-Id，按新版控制台实现：X-Api-Key 必填，appId 可选。
 * seed 集群不强制 appId；`seed-tts-3.0` 文档未确认，先不对外暴露。
 */
export const VOLCENGINE_V3_URL = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';

/** V3 固定要 24 kHz 单声道 PCM，回来自己补 WAV 头。 */
const VOLCENGINE_V3_SAMPLE_RATE = 24_000;

/** `speech_rate`：1.0 倍速为 0，100 为 2 倍速，-50 为 0.5 倍速；超出直接夹住。 */
export function volcengineSpeechRate(speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) return 0;
  return Math.max(-50, Math.min(100, Math.round((speed - 1) * 100)));
}

/** V3 端点：默认的 V1 地址改写成 V3；已经写到 V3 的原样用，其余落到官方 V3。 */
export function volcengineV3Url(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) return VOLCENGINE_V3_URL;
  if (/\/api\/v3\/tts\/unidirectional$/i.test(base)) return base;
  const mapped = base.replace(/\/api\/v1\/tts$/i, '/api/v3/tts/unidirectional');
  return mapped !== base ? mapped : VOLCENGINE_V3_URL;
}

/** `https://api.xiaomimimo.com/v1` → `.../v1/chat/completions`；已经写到端点的原样用。 */
export function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new CloudError('云端地址没填（MiMo 默认 https://api.xiaomimimo.com/v1）', 'config');
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
}

/** Fish Audio 的合成端点是 `{base}/tts`（MessagePack 请求体）。 */
export function fishTtsUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new CloudError('云端地址没填（Fish 默认 https://api.fish.audio/v1）', 'config');
  return /\/tts$/i.test(base) ? base : `${base}/tts`;
}

/** MessagePack 字符串（fixstr / str8 / str16），Fish 的请求体只放字符串字段。 */
function msgpackString(value: string): Buffer {
  const data = Buffer.from(value, 'utf8');
  if (data.length < 32) return Buffer.concat([Buffer.from([0xa0 + data.length]), data]);
  if (data.length < 256) return Buffer.concat([Buffer.from([0xd9, data.length]), data]);
  if (data.length < 65536) {
    const head = Buffer.alloc(3);
    head[0] = 0xda;
    head.writeUInt16BE(data.length, 1);
    return Buffer.concat([head, data]);
  }
  throw new CloudError('Fish 的单句文本太长（超过 64 KB），先拆句再合成', 'config');
}

/** 只编码一层 string→string 的 map（fixmap），够 Fish 的 text / reference_id / format 用。 */
export function msgpackMap(fields: Record<string, string>): Buffer {
  const rows = Object.entries(fields);
  if (rows.length > 15) throw new CloudError('Fish 请求字段过多', 'config');
  return Buffer.concat([Buffer.from([0x80 + rows.length]), ...rows.flatMap(([k, v]) => [msgpackString(k), msgpackString(v)])]);
}

/** 解 base64 音频（MiMo / 火山引擎），校验字符集避免把错误页当音频。 */
function base64Audio(value: unknown, label: string): Buffer {
  if (typeof value !== 'string' || !value) throw new CloudError(`${label} 没返回音频数据`, 'bad-audio');
  const clean = value.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw new CloudError(`${label} 返回的音频不是合法的 base64`, 'bad-audio');
  return Buffer.from(clean, 'base64');
}
function xmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!));
}

/** 从音色名推 SSML 的 `xml:lang`（`zh-CN-YunxiaNeural` → `zh-CN`），推不出按中文。 */
function azureLocale(voice: string): string {
  return /^([a-z]{2,3}-[A-Z]{2})/.exec(voice)?.[1] ?? 'zh-CN';
}

/** 响应头里没有格式信息时，按前几个字节判断厂商实际回了什么（只用于报错文案）。 */
export function audioKind(buf: Buffer): string {
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'WAV';
  if (buf.length >= 3 && buf.toString('ascii', 0, 3) === 'ID3') return 'MP3';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) return 'MP3';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'OggS') return 'OGG';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'fLaC') return 'FLAC';
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return 'M4A';
  return '未知格式';
}

/** 把 32 位立体声降成单声道（厂商偶尔回立体声；播放器只吃单声道）。 */
function downmix(pcm: Buffer, channels: number): Buffer {
  if (channels <= 1) return pcm;
  const frames = Math.floor(pcm.length / (2 * channels));
  const out = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) sum += pcm.readInt16LE((i * channels + c) * 2);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / channels))), i * 2);
  }
  return out;
}

/** 不支持的原因（服务端报错也用它，保证界面与日志口径一致）。 */
const UNSUPPORTED_REASON: Record<string, string> = {
  python: '需要本机安装 Python 语音包，本插件不内置',
  pcm: '只返回无头 PCM，拿不到可校验的 WAV',
  mp3: '只返回 mp3 / ogg 等压缩格式，本插件不做解码',
  unverified: '接口文档无法核实，暂不接入',
  local: '这是本机/局域网的 GPT-SoVITS，请改用本地引擎或本机语音接口',
  url: '只返回下载地址，无法保证是 WAV',
};

/** 火山引擎 V3：新版控制台用 X-Api-Key；appId 有就带上，没有也能发。音频要 pcm。 */
function buildVolcengineV3Request(text: string, opts: CloudOptions, resourceId: string): { url: string; headers: Record<string, string>; body: string; v3: true } {
  const headers: Record<string, string> = {
    accept: 'application/x-ndjson',
    'content-type': 'application/json',
    'X-Api-Key': opts.key,
    'X-Api-Resource-Id': resourceId,
    'X-Api-Request-Id': randomUUID(),
  };
  const appId = (opts.appId ?? '').trim();
  if (appId) headers['X-Api-App-Id'] = appId;
  return {
    url: volcengineV3Url(opts.baseUrl),
    headers,
    v3: true,
    body: JSON.stringify({
      user: { uid: 'gp-sovits' },
      req_params: {
        text,
        speaker: opts.voice.trim(),
        audio_params: {
          format: 'pcm',
          sample_rate: VOLCENGINE_V3_SAMPLE_RATE,
          speech_rate: volcengineSpeechRate(opts.speed),
        },
      },
    }),
  };
}

/** 按厂商拼一次请求；文本字段、鉴权头、请求体形状全在这里分流。 */
function buildRequest(spec: CloudProviderSpec, text: string, opts: CloudOptions): { url: string; headers: Record<string, string>; body: string | Buffer; v3?: boolean } {
  const headers: Record<string, string> = { accept: 'audio/wav', 'x-request-id': randomUUID() };
  const body: Record<string, unknown> = {};
  switch (spec.id) {
    case 'breeze': {
      // Breeze Blue：`xi-api-key` 鉴权，文本字段是 `text`，模型留空由服务商自动选。
      headers['content-type'] = 'application/json';
      headers['xi-api-key'] = opts.key;
      body.text = text;
      const model = opts.model.trim();
      if (model && model !== 'tts-1') body.model_id = model;
      const lang = (opts.language ?? '').trim().toLowerCase();
      if (/^[a-z]{2}$/.test(lang)) {
        if (BREEZE_ZH_EN_MODELS.includes(model) && lang !== 'zh' && lang !== 'en') {
          throw new CloudError(
            `Breeze Blue 模型 ${model} 只支持中文（zh）和英文（en），不支持当前语种 ${lang}；请把云端模型改为 breeze-tts-2-multilingual，或把语种改为中文/英文`,
            'config',
          );
        }
        body.language_code = lang;
      }
      const instructions = (opts.instructions ?? '').trim();
      if (instructions) body.instructions = instructions;
      // 语速映射到 Breeze 的 voice_settings.speed（0.5–2.0，1 倍默认不发）。
      const speed = Number.isFinite(opts.speed) && opts.speed > 0 ? Math.min(2, Math.max(0.5, opts.speed)) : 1;
      if (speed !== 1) body.voice_settings = { speed };
      return { url: `${breezeSpeechUrl(opts.baseUrl, opts.voice)}?output_format=wav`, headers, body: JSON.stringify(body) };
    }
    case 'azure': {
      const locale = azureLocale(opts.voice.trim());
      const rate = Number.isFinite(opts.speed) && opts.speed > 0 ? Math.min(2, Math.max(0.5, opts.speed)) : 1;
      const prosody = `<prosody rate="${rate}">${xmlEscape(text)}</prosody>`;
      const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}">`
        + `<voice name="${xmlEscape(opts.voice.trim())}">${prosody}</voice></speak>`;
      headers['content-type'] = 'application/ssml+xml';
      headers['Ocp-Apim-Subscription-Key'] = opts.key;
      // riff = WAV；不用 mp3 输出格式，省得回来还要转码。
      headers['X-Microsoft-OutputFormat'] = 'riff-24khz-16bit-mono-pcm';
      return { url: azureSpeechUrl(opts.region ?? ''), headers, body: ssml };
    }
    case 'minimax': {
      headers['content-type'] = 'application/json';
      headers.authorization = `Bearer ${opts.key}`;
      const speed = Number.isFinite(opts.speed) && opts.speed > 0 ? Math.min(2, Math.max(0.5, opts.speed)) : 1;
      body.model = opts.model.trim() || 'speech-2.8-turbo';
      body.text = text;
      body.stream = false;
      // hex 是 t2a_v2 的非流式默认输出；wav 由 audio_setting.format 指定。
      body.output_format = 'hex';
      body.language_boost = 'auto';
      body.voice_setting = { voice_id: opts.voice.trim(), ...(speed !== 1 ? { speed } : {}) };
      body.audio_setting = { format: 'wav', sample_rate: 32000, bitrate: 128000, channel: 1 };
      return { url: minimaxSpeechUrl(opts.baseUrl, opts.groupId ?? ''), headers, body: JSON.stringify(body) };
    }
    case 'elevenlabs': {
      headers['content-type'] = 'application/json';
      headers['xi-api-key'] = opts.key;
      body.text = text;
      body.model_id = opts.model.trim() || 'eleven_multilingual_v2';
      // wav_24000 是标准档就能用的 WAV 输出（44.1 kHz 的 WAV 要 Pro）。
      return { url: `${elevenLabsSpeechUrl(opts.baseUrl, opts.voice)}?output_format=wav_24000`, headers, body: JSON.stringify(body) };
    }
    case 'volcengine': {
      const cluster = (opts.cluster ?? '').trim() || 'volcano_tts';
      // cluster 前缀分流：seed-* 走 V3（资源 ID 就是 cluster），其余保持 V1。
      if (isVolcengineV3Cluster(cluster)) return buildVolcengineV3Request(text, opts, cluster);
      const appId = (opts.appId ?? '').trim();
      if (!appId) throw new CloudError('火山引擎 V1 的应用 ID（appId）没填；用 seed-* 集群走 V3 时可以不填', 'config');
      headers['content-type'] = 'application/json';
      // 豆包语音的鉴权头格式是 `Bearer; <token>`（分号和空格都保留）。
      headers.authorization = `Bearer; ${opts.key}`;
      body.app = { appid: appId, token: opts.key, cluster };
      body.user = { uid: 'gp-sovits' };
      const speed = Number.isFinite(opts.speed) && opts.speed > 0 ? Math.min(3, Math.max(0.2, opts.speed)) : 1;
      body.audio = { voice_type: opts.voice.trim(), encoding: 'wav', speed_ratio: speed };
      body.request = { reqid: randomUUID(), text, text_type: 'plain', operation: 'query' };
      return { url: opts.baseUrl.trim() || 'https://openspeech.bytedance.com/api/v1/tts', headers, body: JSON.stringify(body), v3: false };
    }
    case 'mimo': {
      headers['content-type'] = 'application/json';
      // 官方文档的两种鉴权任选其一：这里用 `api-key`（第一方案）。
      headers['api-key'] = opts.key;
      body.model = opts.model.trim() || 'mimo-v2.5-tts';
      body.messages = [{ role: 'assistant', content: text }];
      body.audio = { format: 'wav', ...(opts.voice.trim() ? { voice: opts.voice.trim() } : {}) };
      return { url: chatCompletionsUrl(opts.baseUrl), headers, body: JSON.stringify(body) };
    }
    case 'fish': {
      headers['content-type'] = 'application/msgpack';
      headers.authorization = `Bearer ${opts.key}`;
      const model = opts.model.trim();
      if (model) headers.model = model;
      return {
        url: fishTtsUrl(opts.baseUrl),
        headers,
        body: msgpackMap({ text, reference_id: opts.voice.trim(), format: 'wav' }),
      };
    }
    case 'kitta': {
      // Kitta Audio 的 OpenAI 兼容端点：POST {base}/audio/speech，WAV 由 response_format 指定。
      headers['content-type'] = 'application/json';
      headers.authorization = `Bearer ${opts.key}`;
      body.model = opts.model.trim() || 'fishaudio-s21pro-flash';
      body.voice = opts.voice.trim();
      body.input = text;
      body.response_format = 'wav';
      // 文档语速范围是 0.5–2，超出直接 400；这里先夹住。
      if (Number.isFinite(opts.speed) && opts.speed > 0) body.speed = Math.min(2, Math.max(0.5, opts.speed));
      return { url: speechUrl(opts.baseUrl), headers, body: JSON.stringify(body) };
    }
    default: {
      headers['content-type'] = 'application/json';
      headers.authorization = `Bearer ${opts.key}`;
      body.model = opts.model.trim() || 'tts-1';
      body.voice = opts.voice.trim();
      body.input = text;
      body.response_format = 'wav';
      if (Number.isFinite(opts.speed) && opts.speed > 0) body.speed = Math.min(4, Math.max(0.25, opts.speed));
      return { url: speechUrl(opts.baseUrl), headers, body: JSON.stringify(body) };
    }
  }
}

/** MiniMax 的音频在 JSON 的 `data.audio` 里，是 hex；只做 hex → 字节，不做解码。 */
function minimaxAudio(raw: Buffer, key: string): Buffer {
  let parsed: { data?: { audio?: unknown }; base_resp?: { status_code?: unknown; status_msg?: unknown } };
  try {
    parsed = JSON.parse(raw.toString('utf8')) as typeof parsed;
  } catch {
    throw new CloudError('MiniMax 回的不是 JSON（检查地址是否指向 /t2a_v2）', 'failed');
  }
  const code = parsed?.base_resp?.status_code;
  if (code !== 0) {
    const msg = redact(String(parsed?.base_resp?.status_msg ?? ''), key).trim();
    throw new CloudError(`MiniMax 合成失败（${String(code ?? '未知')}）：${msg || '没有返回音频'}`, code === 1004 ? 'auth' : 'failed');
  }
  const hex = parsed?.data?.audio;
  if (typeof hex !== 'string' || !hex || hex.length % 2 || /[^0-9a-f]/i.test(hex)) {
    throw new CloudError('MiniMax 没返回有效音频（data.audio 为空或不是 hex）', 'bad-audio');
  }
  return Buffer.from(hex, 'hex');
}

/** MiMo 走 chat/completions，音频是 base64 在 `choices[0].message.audio.data`。 */
function mimoAudio(raw: Buffer): Buffer {
  let parsed: { choices?: Array<{ message?: { audio?: { data?: unknown } } }> };
  try {
    parsed = JSON.parse(raw.toString('utf8')) as typeof parsed;
  } catch {
    throw new CloudError('MiMo 回的不是 JSON（检查地址是否指向 /chat/completions）', 'failed');
  }
  return base64Audio(parsed?.choices?.[0]?.message?.audio?.data, 'MiMo');
}

/** 火山引擎的音频是 base64，成功码是 0 或 3000（不同版本文档两种都出现过）。 */
function volcengineAudio(raw: Buffer, key: string): Buffer {
  let parsed: { code?: unknown; message?: unknown; data?: unknown };
  try {
    parsed = JSON.parse(raw.toString('utf8')) as typeof parsed;
  } catch {
    throw new CloudError('火山引擎回的不是 JSON（检查地址是否指向 /api/v1/tts）', 'failed');
  }
  const code = parsed?.code;
  if (code !== undefined && code !== 0 && code !== 3000) {
    const msg = redact(String(parsed?.message ?? ''), key).trim();
    throw new CloudError(`火山引擎合成失败（${String(code)}）：${msg || '没有返回音频'}`, 'failed');
  }
  const data = parsed?.data;
  const payload = typeof data === 'string' ? data : (data && typeof data === 'object' ? (data as { data?: unknown }).data : undefined);
  return base64Audio(payload, '火山引擎');
}

/**
 * 火山引擎 V3 的响应是逐行 NDJSON：音频行 `code=0`、`data` 是 base64；结束行 `code=20000000`。
 * 半行会跨网络分片到达，这里自己按换行缓冲；任何错误行都直接抛，避免把半截音频当成功。
 */
async function volcengineV3Pcm(res: Response, key: string): Promise<Buffer> {
  if (!res.body) throw new CloudError('火山引擎 V3 没返回响应体', 'failed');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks: Buffer[] = [];
  let pending = '';
  const consume = (raw: string): void => {
    const line = raw.trim();
    if (!line) return;
    let parsed: { code?: unknown; message?: unknown; data?: unknown };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      throw new CloudError('火山引擎 V3 返回了无法解析的行（不是 NDJSON）', 'failed');
    }
    const code = typeof parsed?.code === 'number' ? parsed.code : Number(parsed?.code);
    if (code === 0) {
      if (parsed.data !== null && parsed.data !== undefined && parsed.data !== '') {
        chunks.push(base64Audio(parsed.data, '火山引擎 V3'));
      }
      return;
    }
    if (code === 20000000) return;
    const msg = redact(String(parsed?.message ?? ''), key).trim();
    const kind: CloudErrorKind = code === 45000000 ? 'auth' : /quota|concurrency/i.test(msg) ? 'rate' : 'failed';
    throw new CloudError(`火山引擎 V3 合成失败（${String(parsed?.code ?? '未知')}）：${msg || '没有返回音频'}`, kind);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let at = pending.indexOf('\n');
      while (at >= 0) {
        consume(pending.slice(0, at));
        pending = pending.slice(at + 1);
        at = pending.indexOf('\n');
      }
    }
    pending += decoder.decode();
    if (pending.trim()) consume(pending);
  } finally {
    reader.releaseLock();
  }
  if (!chunks.length) throw new CloudError('火山引擎 V3 没返回音频数据', 'bad-audio');
  return Buffer.concat(chunks);
}

/** 合成一句；失败抛 `CloudError`，消息已脱敏。 */
export async function synthCloud(text: string, opts: CloudOptions, signal?: AbortSignal): Promise<CloudAudio> {
  if (!opts.key) throw new CloudError('云端密钥还没设置（面板里填一次即可）', 'config');
  if (!opts.voice.trim()) throw new CloudError('云端音色没选（先添加一个 voice id）', 'config');
  const spec = resolveCloudProvider(opts.provider ?? '', opts.baseUrl);
  if (spec.status === 'unsupported') {
    const why = UNSUPPORTED_REASON[spec.note ?? 'unverified'] ?? UNSUPPORTED_REASON.unverified;
    throw new CloudError(`「${spec.name}」暂不支持：${why}`, 'config');
  }
  const req = buildRequest(spec, text, opts);
  const url = req.url;
  const headers = req.headers;
  const body = req.body;

  const timeoutMs = Math.max(5000, opts.timeoutMs);
  const started = Date.now();
  let res: Response | undefined;
  let firstFailure: CloudError | undefined;
  let ctrl: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const onAbort = (): void => { ctrl?.abort(signal?.reason); };
  const stopGuard = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (signal) signal.removeEventListener('abort', onAbort);
  };
  // 超时与取消要覆盖整个请求，包括响应头回来之后的读响应体阶段；否则厂商发完头就卡住会把工具拖死。
  const guardFailure = (): CloudError | null => {
    if (signal?.aborted) return new CloudError('这一句被取消了', 'failed');
    if (timedOut) return new CloudError(`云端超时（${Math.round(timeoutMs / 1000)} s 没回完）`, 'timeout');
    return null;
  };
  const mapNetwork = (err: unknown): CloudError => {
    const raw = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
    const causeText = cause instanceof Error ? `${cause.name}: ${cause.message}` : cause ? String(cause) : '';
    const msg = redact(causeText ? `${raw}（${causeText}）` : raw, opts.key);
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg)) return new CloudError('云端地址解析失败（DNS）', 'network');
    if (/ECONNREFUSED|ECONNRESET|socket hang up|terminated|UND_ERR_SOCKET|other side closed/i.test(msg)) {
      return new CloudError('连不上云端（连接被拒或中断）', 'network');
    }
    if (/certificate|TLS|SSL/i.test(msg)) return new CloudError('云端 TLS 握手失败（证书问题）', 'network');
    if (/UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|timeout/i.test(msg)) return new CloudError('连接云端超时', 'timeout');
    return new CloudError(`云端请求失败：${msg}`, 'network');
  };
  // Breeze Blue 这类厂商偶尔会直接断连，undici 只给一个笼统的 `fetch failed`。
  // 网络层失败自动重试一次，并把 err.cause 里的真实错误码带出来，别让用户只看到四个字。
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted) throw new CloudError('这一句被取消了', 'failed');
      timedOut = false;
      ctrl = new AbortController();
      timer = setTimeout(() => { timedOut = true; ctrl?.abort(); }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        res = await fetch(url, {
          method: 'POST',
          headers,
          body: typeof body === 'string' ? body : new Uint8Array(body),
          signal: ctrl.signal,
        });
        break;
      } catch (err) {
        const stopped = guardFailure();
        stopGuard();
        ctrl = undefined;
        if (stopped) throw stopped;
        const mapped = mapNetwork(err);
        if (attempt === 0) {
          firstFailure = mapped;
          await new Promise((resolve) => setTimeout(resolve, 300));
          continue;
        }
        const note = spec.id === 'breeze' ? '；Breeze Blue 已自动重试一次' : '（已自动重试 1 次）';
        throw new CloudError(`${mapped.message}${note}`, mapped.kind);
      }
    }
    if (!res) throw firstFailure ?? new CloudError('云端请求失败', 'network');

  if (!res.ok) {
    let raw = '';
    try {
      raw = await res.text();
    } catch {
      const stopped = guardFailure();
      if (stopped) throw stopped;
    }
    let detail = raw.slice(0, 300);
    try {
      const j = JSON.parse(raw) as { error?: { message?: string } | string; message?: string; detail?: string };
      const e = j.error;
      detail = (typeof e === 'string' ? e : e?.message) ?? j.message ?? j.detail ?? detail;
    } catch { /* 非 JSON 用原文 */ }
    detail = redact(String(detail), opts.key).trim();
    if (res.status === 401 || res.status === 403) {
      // 火山引擎 V1 / V3 的凭证不是同一种：V1 是 Access Token，V3 是 X-Api-Key；
      // 403 还常是资源 ID / 音色代际不匹配。把两套排查分别写清楚，省得用户继续试 AK/SK。
      const hint = spec.id === 'volcengine'
        ? (req.v3
          ? (res.status === 401
            ? '；火山引擎 V3：密钥要填新版控制台的 API Key（X-Api-Key），不是 Access Token / AccessKey / Secret Key / 方舟 API Key'
            : '；火山引擎 V3：API Key 有效但无权限。检查 X-Api-Resource-Id 是否与音色代际匹配（seed-tts-2.0 用于豆包语音合成 2.0 音色，seed-icl-2.0 用于声音复刻 2.0 音色），以及语音合成服务是否开通')
          : (res.status === 401
            ? '；火山引擎 V1：密钥要填控制台的 Access Token（不是 AccessKey / Secret Key / API Key），请求头必须是 Bearer; <token>'
            : '；火山引擎 V1：Token 有效但无权限。系统音色 cluster 用 volcano_tts，自己复刻的音色用 volcano_icl；豆包语音合成 2.0 音色请把 cluster 改成 seed-tts-2.0 走 V3；再检查 voice_type 是否属于该集群、语音合成服务是否开通'))
        : spec.id === 'breeze'
          ? (res.status === 401
            ? '；Breeze Blue：401 表示密钥缺失、格式不对、被删除或被禁用（浏览器登录会话也会 401）。到 https://breezeblue.ai/app/developer/api-keys 重新启用或新建，确认是 brz_ 开头的开发者 API Key；可用 GET https://api.breeze.blue/v1/api-keys/current 自查状态，禁用/过期就换一个 key'
            : '；Breeze Blue：密钥有效但无该资源的权限，检查账户套餐、音色归属和 API Key 的访问范围')
          : '';
      throw new CloudError(`云端拒绝鉴权（HTTP ${res.status}）：${detail || '密钥无效'}${hint}`, 'auth');
    }
    if (res.status === 402) {
      const hint = spec.id === 'breeze'
        ? '；Breeze Blue：这是这个 API Key 的额度上限用完（不是账户余额），到 API Keys 页面提高/重置额度，或换一个 key'
        : '';
      throw new CloudError(`云端额度不足（HTTP 402）：${detail}${hint}`, 'quota');
    }
    if (res.status === 429) throw new CloudError(`云端限流（HTTP 429）：${detail || '稍后再试'}`, 'rate');
    // 火山引擎 V1 把 voice_type / cluster 不匹配报成 500 + Init Engine Instance failed，
    // 不是服务端故障；直接把正确的集群写出来。V3 的同类错误在 NDJSON 里，不走这里。
    const clusterHint = spec.id === 'volcengine' && !req.v3 && /Init Engine Instance failed|Fail to feed text/i.test(detail)
      ? '；火山引擎：voice_type 与 cluster 不匹配。自己复刻的音色用 volcano_icl，系统音色用 volcano_tts'
      : '';
    const breezeHint = spec.id === 'breeze' && res.status === 422
      ? '；Breeze Blue：请求参数校验失败，常见原因是模型与语种不匹配（breeze-tts-2 / breeze-tts-2.6 仅支持 zh、en，多语种请用 breeze-tts-2-multilingual）'
      : '';
    throw new CloudError(`云端合成失败（HTTP ${res.status}）：${detail}${clusterHint}${breezeHint}`, 'failed');
  }

  if (req.v3) {
    const pcm = await volcengineV3Pcm(res, opts.key);
    return { wav: wavBytes(pcm, VOLCENGINE_V3_SAMPLE_RATE), pcm, sampleRate: VOLCENGINE_V3_SAMPLE_RATE, ms: Date.now() - started };
  }

  let bytes: Buffer = Buffer.from(await res.arrayBuffer());
  if (spec.id === 'minimax') bytes = minimaxAudio(bytes, opts.key);
  else if (spec.id === 'mimo') bytes = mimoAudio(bytes);
  else if (spec.id === 'volcengine') bytes = volcengineAudio(bytes, opts.key);
  const wav = bytes;
  const head = parseWavHeader(wav);
  if (!head) {
    const kind = audioKind(wav);
    throw new CloudError(
      kind === 'WAV'
        ? '云端回的 WAV 不完整（缺 fmt 或 data 块），请稍后再试。'
        : `厂商没有按请求返回 WAV（收到 ${kind}）。云端只接受 WAV；这类厂商暂不支持，本插件不做转码。`,
      'bad-audio',
    );
  }
  const rawPcm = wav.subarray(head.dataStart);
  const pcm = downmix(rawPcm, head.channels);
  if (!pcm.length) throw new CloudError('云端回了空音频', 'bad-audio');
  return { wav, pcm, sampleRate: head.sampleRate, ms: Date.now() - started };
  } catch (err) {
    if (err instanceof CloudError) throw err;
    const stopped = guardFailure();
    if (stopped) throw stopped;
    throw mapNetwork(err);
  } finally {
    stopGuard();
    ctrl = undefined;
  }
}
