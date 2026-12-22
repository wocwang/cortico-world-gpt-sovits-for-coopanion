/**
 * 云端音色清单：默认值与可选的「从服务商拉取」。
 *
 * OpenAI 兼容协议里没有标准的「列出音色」端点（官方只有 `/audio/speech`），所以清单主要靠内置：
 * 默认地址是 OpenAI 时直接给出官方音色并选中 `alloy`，用户只需要填密钥就能出声。
 * 用户自己维护的清单永远优先；只有「清单为空且没显式选过音色」时才用默认值，且不写盘。
 *
 * 拉取按所选厂商走：
 * - 自定义 / OpenAI 兼容：`GET {base}/audio/voices`（没有这个端点的会 404）
 * - Breeze Blue：`GET {base}/voices`（`xi-api-key`）
 * - ElevenLabs：`GET {base}/voices`（`xi-api-key`，`{ voices: [{ voice_id, name }] }`）
 * - Azure：`GET https://{region}.tts.speech.microsoft.com/cognitiveservices/voices/list`（`Ocp-Apim-Subscription-Key`）
 * - MiniMax：没有清单端点，界面只让手动填 voice id
 */
import { CloudError, isBreezeBlueBase, redact } from './cloud.ts';
import { resolveCloudProvider, type CloudProviderSpec } from './cloud-providers.ts';

export interface CloudVoice {
  /** 请求里的 `voice` 字段。 */
  id: string;
  /** 面板显示名；没有就用 id。 */
  name: string;
  /** true = 这是 OpenAI 官方音色，但当前接口不是 OpenAI（面板会打标并提示）。 */
  official?: boolean;
  /** 服务商返回的语种（`zh` / `zh-CN` / `en`…）；用于厂商不支持服务端语种参数时本地筛选。 */
  language?: string;
  /** true = 用户自己创建/克隆的音色（Breeze `voice_type=personal`、ElevenLabs cloned/generated/professional 等）；清单里优先展示。 */
  personal?: boolean;
}

/** OpenAI 官方 `tts-1` / `tts-1-hd` 支持的音色。 */
export const OPENAI_VOICES: ReadonlyArray<CloudVoice> = [
  { id: 'alloy', name: 'alloy' },
  { id: 'echo', name: 'echo' },
  { id: 'fable', name: 'fable' },
  { id: 'onyx', name: 'onyx' },
  { id: 'nova', name: 'nova' },
  { id: 'shimmer', name: 'shimmer' },
];

/** 地址是不是 OpenAI 官方接口；只认主机名，避免误把第三方镜像当成官方音色。 */
export function isOpenAiBase(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    return host === 'api.openai.com';
  } catch {
    return false;
  }
}

/** 已知服务商的默认音色；不认识的服务商返回空（仍走手动添加）。 */
export function defaultCloudVoices(baseUrl: string): CloudVoice[] {
  return isOpenAiBase(baseUrl) ? [...OPENAI_VOICES] : [];
}

/**
 * 面板实际展示 / 合成实际可用的音色清单。
 * 1. 用户清单非空：原样用，并把单独选过却不在清单里的 id 补进去（老配置只存了 voiceId）。
 * 2. 用户清单为空但选过 id：只显示这一个。
 * 3. 两者都空：按已知服务商给默认（OpenAI → 6 个官方音色）。
 */
export function effectiveCloudVoices(
  configured: ReadonlyArray<CloudVoice> | undefined,
  baseUrl: string,
  selectedId: string,
): CloudVoice[] {
  const user = (configured ?? [])
    .map((v): CloudVoice => {
      const id = String(v.id ?? '').trim();
      const name = String(v.name ?? '').trim();
      const voice: CloudVoice = { id, name: name || id };
      if (v.official) voice.official = true;
      const language = String(v.language ?? '').trim();
      if (language) voice.language = language;
      if (v.personal) voice.personal = true;
      return voice;
    })
    .filter((v) => v.id);
  const selected = selectedId.trim();
  if (user.length) {
    return selected && !user.some((v) => v.id === selected) ? [...user, { id: selected, name: selected }] : user;
  }
  if (selected) {
    // 选过的 id 不覆盖内置默认清单：OpenAI 用户换到 echo 后，其余默认音色仍应可选。
    const defaults = defaultCloudVoices(baseUrl);
    if (!defaults.length) return [{ id: selected, name: selected }];
    return defaults.some((v) => v.id === selected) ? defaults : [...defaults, { id: selected, name: selected }];
  }
  return defaultCloudVoices(baseUrl);
}

/** 生效音色 id：显式选过的优先，否则用清单第一个（含默认清单的 alloy）。 */
export function effectiveCloudVoiceId(selectedId: string, voices: ReadonlyArray<CloudVoice>): string {
  const selected = selectedId.trim();
  return selected || voices[0]?.id || '';
}

/**
 * `https://api.openai.com/v1` → `.../v1/audio/voices`；已经写到 `/audio/speech` 的基址先把这段剥掉。
 * Breeze Blue / ElevenLabs 的清单在 `GET {base}/voices`；Azure 按区域拼 `voices/list`。
 * `provider` 留空时按地址推断，老配置行为不变。
 */
export function voicesUrl(baseUrl: string, provider = '', region = ''): string {
  const spec = resolveCloudProvider(provider, baseUrl);
  if (spec.id === 'azure') return azureVoicesUrl(region);
  if (!spec.voiceList) throw new CloudError(`「${spec.name}」没有音色清单端点，请手动填写 voice id`, 'config');
  const base = baseUrl.trim().replace(/\/+$/, '').replace(/\/audio\/speech$/i, '');
  if (!base) throw new CloudError('云端地址没填（要填到 /v1 这一层）', 'config');
  if (spec.id === 'breeze' || spec.id === 'elevenlabs' || isBreezeBlueBase(base)) {
    const stem = base.replace(/\/text-to-speech\/[^/]+$/i, '');
    return /\/voices$/i.test(stem) ? stem : `${stem}/voices`;
  }
  return /\/audio\/voices$/i.test(base) ? base : `${base}/audio/voices`;
}

/** Azure 的清单地址跟合成一样按区域拼；区域没填就明确报错，不猜。 */
function azureVoicesUrl(region: string): string {
  const clean = region.trim().toLowerCase();
  if (!clean) throw new CloudError('Azure 区域没填（如 eastus、eastasia）', 'config');
  if (!/^[a-z0-9]+$/.test(clean)) throw new CloudError(`Azure 区域格式不对：${clean}（只允许小写字母和数字）`, 'config');
  return `https://${clean}.tts.speech.microsoft.com/cognitiveservices/voices/list`;
}

/** 单条音色；兼容 `{id}` / `{voice_id}` / `{name}` / Azure 的 `{ShortName, LocalName}` / 纯字符串。 */
function voiceOf(item: unknown): CloudVoice | null {
  if (typeof item === 'string') {
    const id = item.trim();
    return id ? { id, name: id } : null;
  }
  if (!item || typeof item !== 'object') return null;
  const row = item as Record<string, unknown>;
  const id = String(row.id ?? row.voice_id ?? row.voiceId ?? row.ShortName ?? row.shortName ?? row.name ?? row.value ?? '').trim();
  if (!id) return null;
  const name = String(row.display_name ?? row.displayName ?? row.LocalName ?? row.localName ?? row.name ?? '').trim();
  // 语种用来在「厂商不支持服务端语种参数」时本地过滤；各家字段名不同，取不到就不带。
  const labels = row.labels && typeof row.labels === 'object' ? row.labels as Record<string, unknown> : {};
  const language = String(row.language_code ?? row.languageCode ?? row.language ?? row.Locale ?? row.locale ?? labels.language ?? '').trim();
  // 自建音色标记：Breeze 用 voice_type=personal；ElevenLabs 用 category=cloned/generated/professional；
  // 其它厂商若有 personal / is_custom / custom 也认。
  const kind = String(row.voice_type ?? row.voiceType ?? row.category ?? '').trim().toLowerCase();
  const personal = row.personal === true || row.is_custom === true || row.custom === true
    || kind === 'personal' || kind === 'cloned' || kind === 'generated' || kind === 'professional';
  return {
    id,
    name: name || id,
    ...(language ? { language } : {}),
    ...(personal ? { personal: true } : {}),
  };
}

/** 解析服务商返回的清单：裸数组、`{voices}`、`{data}` 都认，id 去重；默认不限制条数。 */
export function parseVoiceList(raw: unknown, limit = Number.POSITIVE_INFINITY): CloudVoice[] {
  const rows: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { voices?: unknown }).voices)
      ? (raw as { voices: unknown[] }).voices
      : raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown }).data)
        ? (raw as { data: unknown[] }).data
        : [];
  const out: CloudVoice[] = [];
  for (const row of rows) {
    const voice = voiceOf(row);
    if (voice && !out.some((v) => v.id === voice.id)) out.push(voice);
  }
  if (!Number.isFinite(limit)) return out;
  return out.slice(0, Math.max(1, Math.floor(limit)));
}

/** 关键词匹配单个音色：名称或 id 包含关键词（不区分大小写）；空关键词恒为真。 */
export function voiceMatchesKeyword(voice: CloudVoice, keyword: string): boolean {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return true;
  return voice.name.toLowerCase().includes(kw) || voice.id.toLowerCase().includes(kw);
}

/** 本地关键词筛选：命中的保留，其余去掉；空关键词返回原清单。 */
function filterByKeyword(voices: CloudVoice[], keyword: string): CloudVoice[] {
  if (!keyword.trim()) return voices;
  return voices.filter((v) => voiceMatchesKeyword(v, keyword));
}

/** 用户自建音色排最前，其余保持服务商返回顺序（稳定排序）。 */
export function personalVoicesFirst(voices: ReadonlyArray<CloudVoice>): CloudVoice[] {
  return [...voices.filter((v) => v.personal), ...voices.filter((v) => !v.personal)];
}

/** Breeze 每页最多 100 条；翻页上限只是防服务商一直回 has_more 导致死循环。 */
const BREEZE_PAGE_SIZE = 100;
const MAX_BREEZE_PAGES = 100;

/** Breeze 响应里的 `has_more`；缺失按 false 处理（只取一页）。 */
function hasMore(raw: unknown): boolean {
  return !!raw && typeof raw === 'object' && (raw as { has_more?: unknown }).has_more === true;
}

/**
 * 尽力拉取服务商的音色清单，鉴权按厂商走：Azure 用订阅密钥头，Breeze / ElevenLabs 用 `xi-api-key`，
 * 其余用 `Bearer`。没有清单端点的服务商直接给可读错误；密钥始终脱敏。
 *
 * 不按语种过滤：云端音色自带发音语种，`yue` 等非 ISO 639-1 代码还会被服务商直接 400。
 * `query.keyword` 是音色名：Breeze 走服务端 `search` 直接命中；其它厂商在本地按名称/id 过滤。
 *
 * Breeze 目录有上万条默认音色，全量翻页非常慢，所以：
 * - 给了音色名：只请求 `search=音色名` 的第一页，直接命中；
 * - 没给音色名：翻完用户自建音色（`voice_type=personal`，通常几条）+ 默认目录第一页（100 条）。
 * 返回前把用户自建音色稳定排到最前。
 */
export async function fetchCloudVoices(
  baseUrl: string,
  key: string,
  timeoutMs = 60_000,
  provider = '',
  region = '',
  query: { keyword?: string } = {},
): Promise<CloudVoice[]> {
  if (!key) throw new CloudError('云端密钥还没设置', 'config');
  const spec: CloudProviderSpec = resolveCloudProvider(provider, baseUrl);
  const keyword = (query.keyword ?? '').trim();
  const base = voicesUrl(baseUrl, spec.id, region);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (spec.id === 'azure') headers['Ocp-Apim-Subscription-Key'] = key;
  else if (spec.id === 'breeze' || spec.id === 'elevenlabs' || isBreezeBlueBase(baseUrl)) headers['xi-api-key'] = key;
  else headers.authorization = `Bearer ${key}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(5000, timeoutMs));
  const timedOut = new CloudError('拉取音色清单超时', 'timeout');
  const readPage = async (url: string): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetch(url, { method: 'GET', headers, signal: ctrl.signal });
    } catch (err) {
      if (ctrl.signal.aborted) throw timedOut;
      const msg = redact(err instanceof Error ? err.message : String(err), key);
      throw new CloudError(`拉取音色清单失败：${msg}`, 'network');
    }
    if (!res.ok) {
      let rawDetail = '';
      try {
        rawDetail = await res.text();
      } catch {
        if (ctrl.signal.aborted) throw timedOut;
      }
      const detail = redact(rawDetail.slice(0, 200), key).trim();
      if (res.status === 401 || res.status === 403) throw new CloudError(`服务商拒绝鉴权（HTTP ${res.status}）：${detail || '密钥无效'}`, 'auth');
      if (res.status === 404) throw new CloudError(`服务商没有提供音色清单端点（HTTP 404）：${url}`, 'failed');
      throw new CloudError(`拉取音色清单失败（HTTP ${res.status}）：${detail || '稍后再试'}`, 'failed');
    }
    try {
      return await res.json();
    } catch {
      if (ctrl.signal.aborted) throw timedOut;
      return null;
    }
  };
  const pageUrl = (params: Record<string, string>): string => {
    const p = new URLSearchParams(params);
    return `${base}${base.includes('?') ? '&' : '?'}${p.toString()}`;
  };
  const breezeVoices = async (): Promise<CloudVoice[]> => {
    if (keyword) {
      // 服务端 search 直接按音色名命中，只取第一页不翻页，避免慢。
      const raw = await readPage(pageUrl({ search: keyword, page_size: String(BREEZE_PAGE_SIZE), page: '1' }));
      return parseVoiceList(raw);
    }
    const mine: CloudVoice[] = [];
    for (let page = 1; page <= MAX_BREEZE_PAGES; page++) {
      const raw = await readPage(pageUrl({ voice_type: 'personal', page_size: String(BREEZE_PAGE_SIZE), page: String(page) }));
      const pageVoices = parseVoiceList(raw);
      mine.push(...pageVoices);
      if (!hasMore(raw) || !pageVoices.length) break;
    }
    // 默认目录只取第一页（100 条）：上万条全量翻页要几分钟，找指定音色用上面的音色名搜索直接命中。
    const catalog = parseVoiceList(await readPage(pageUrl({ voice_type: 'default', page_size: String(BREEZE_PAGE_SIZE), page: '1' })));
    return [...mine, ...catalog];
  };
  try {
    const voices = spec.id === 'breeze'
      ? await breezeVoices()
      : parseVoiceList(await readPage(base));
    const seen = new Set<string>();
    const unique = voices.filter((v) => (seen.has(v.id) ? false : (seen.add(v.id), true)));
    // 服务端有 search 的厂商已由服务端筛选；没有的在本地按名称/id 过滤，让音色名真正生效。
    const filtered = keyword && !spec.pullSearchParam ? filterByKeyword(unique, keyword) : unique;
    // 用户自建音色排最前，避免被大量目录音色挤到后面。
    return personalVoicesFirst(filtered);
  } catch (err) {
    if (err instanceof CloudError) throw err;
    if (ctrl.signal.aborted) throw timedOut;
    const msg = redact(err instanceof Error ? err.message : String(err), key);
    throw new CloudError(`拉取音色清单失败：${msg}`, 'network');
  } finally {
    clearTimeout(timer);
  }
}
