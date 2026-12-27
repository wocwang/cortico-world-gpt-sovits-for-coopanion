/**
 * GPTSovits 语音 World:`sovits_speak` 把台词排进队列，逐句经 GPT-SoVITS 流式合成，边收边从本机声卡播放;
 * `sovits_hush` 停下当前一句并清空队列。
 *
 * `sovits_speak` 的返回时机：本机纯外放（非 silent、未开 shareAudio）入队即返回，声音由 pump 异步写入；
 * 云端没有流式，等整句音频回来、开始写声卡前返回；silent / shareAudio 要交付整句 PCM，等合成完再回执。
 * 主循环按顺序执行同一次回复里的工具调用，所以提示词要求先 `sovits_speak`、紧跟 `pet_say`。
 *
 * 推理后端三选一，优先级从高到低：配置的已有服务地址、配置的自备运行时目录、托管安装的运行时与权重。
 * 后两种由本 World 起子进程(见 server.ts),就绪后用中英日各一句预热，预热完才算可用。
 *
 * 环境提示词里的状态是前缀重建时的快照;之后变为可用或不可用时推一条 `gpt-sovits.state` 内部事件，
 * 随下一批事件送达(piggyback),不单独唤醒 bot。
 */
import { createHash } from 'node:crypto';
import { freemem, release } from 'node:os';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { EventEnvelope, Logger, ShutdownExternalCheck, ToolDef, ToolOutcome, World, WorldHost, WorldLamp, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { DeepPartial } from 'cortico/world.ts';
import { nowIso } from 'cortico/core/util.ts';
import { GSV_EXTRACT_BYTES, GSV_VERSION, normalizeVoiceModel, officialVoice, OUTPUT_GAIN, resolveModelVersion, RUNTIME_ASSETS, RUNTIME_EXTRACT_BYTES, RUNTIME_VERSION, SOFTVOICE_EXTRACT_BYTES, SOFTVOICE_VERSION, softvoiceMacRuntimePublished, voiceModelNeedsNormalizing, weightPaths, type ModelVersion } from './catalog.ts';
import { synthCloud } from './cloud.ts';
import { cloudProvider, hiddenCloudProviderId, isVolcengineV3Cluster, providerIdForStore, resolveCloudProvider } from './cloud-providers.ts';
import { findFolders, inspectFolder, isLocalService, probeService } from './gptsovits-folder.ts';
import { GsvCppServer, gsvSynthesize, inspectGsvDir, listGsvDevices, listGsvDevicesSync, normalizeGsvDevice, resolveGsvActualDevice, type GsvDeviceInfo, type GsvReport, type GsvServerState } from './gsv-cpp.ts';
import { GsvJob } from './gsv-install.ts';
import { SoftvoiceServer, RETIRED_SOFTVOICE_PRESET_KEYS, SOFTVOICE_LANGS, SOFTVOICE_ONLY_LANGS, SPEECH_LANG_LABELS, createSoftvoicePack, importSoftvoiceZip, inspectSoftvoiceRuntime, isRetiredSoftvoicePresetKey, listSoftvoiceDevices, listSoftvoiceDevicesSync, listSoftvoicePacks, listSoftvoicePresets, normalizeSoftvoiceRefWav, readSoftvoicePack, removeSoftvoicePack, softvoiceCanHotSwitch, softvoiceLangFor, softvoicePlatformProblem, softvoicePlatformSupported, softvoiceSpecFingerprint, splitSoftvoiceText, validateSoftvoiceWav, type SoftvoiceDeviceInfo, type SoftvoicePackMeta, type SoftvoiceRuntimeReport, type SoftvoiceSnapshot, type SoftvoiceStartSpec } from './softvoice.ts';
import { SoftvoiceJob } from './softvoice-install.ts';
import { defaultCloudVoices, effectiveCloudVoiceId, effectiveCloudVoices, fetchCloudVoices, isOpenAiBase, OPENAI_VOICES, personalVoicesFirst, type CloudVoice } from './cloud-voices.ts';
import { CloudKeyStore } from './secret-store.ts';
import { dirBytes, topLevelBytes } from './disk.ts';
import { cachedHipDevices, detectGpus, fallbackToCpu, listNvidiaDevicesSync, pickTier, type AmdProbe, type GpuVendor, type HipDevice, type NvidiaDevice } from './gpu.ts';
import { AUDIO_BACKEND_OPTIONS, configGroups, DEVICE_OPTIONS, GSV_DEVICE_OPTIONS, GPT_SOVITS_ID, GSV_LEAD_DEFAULT_MS, GSV_LEAD_MAX_MS, LOCAL_BACKEND_OPTIONS, VRAM_CAP_DEFAULT_GB, MODEL_VERSION_OPTIONS, PLAYBACK_MODE_OPTIONS, PROMPT_LANGUAGE_OPTIONS, REF_MAX_SECONDS, REF_MIN_SECONDS, RVC_INDEX_MAX, RVC_INDEX_MIN, RVC_PROTECT_MAX, RVC_PROTECT_MIN, RVC_TIMEOUT_MAX, RVC_TIMEOUT_MIN, SOFTVOICE_DEVICE_OPTIONS, TEXT_LANGUAGE_OPTIONS, TIER_OPTIONS, TORCH_DEVICE_OPTIONS, VOICE_OPTIONS, audioBackendOptions, localBackendOptions, modelVersionOptions, normalizeLocalBackend, normalizePlaybackMode, normalizeSoftvoiceGate, normalizeSoftvoiceHeadTrim, normalizeSoftvoicePad, playbackModeOptions, promptLanguageOptions, systemDeviceLabel, textLanguageOptions, tierOptions, type GptSovitsConfigSection, type TextLanguageScope, type Tier } from './config.ts';
import { effectiveWeights, emotionsOf, emptyWeights, MAX_EMOTIONS_PER_VOICE, NEW_VOICE_PRESET, newCustomVoiceId, newEmotionId, selectedCustomVoice, UNNAMED_VOICE, validateCustomVoice, validateEmotion, type CustomVoice, type VoiceEmotion } from './custom-voice.ts';
import { startHttpTts, SING_MARK, type HttpTtsHandle, type SynthResult, type TtsJob } from './http-tts.ts';
import { channelWords, languageWords, panelText, qqbotWords, shareWords, shutdownWords, stateWords } from './i18n.ts';
import { isLinkEntry, isRuntimeDir, removeTreeSafely, RuntimeJob, WeightsJob, type JobState } from './install.ts';
import { LEAD_CAP_MS, PLAYBACK_LEAD_CPU_DEFAULT, Player, applyGain, effectivePlaybackLead, listOutputDevices, playbackLeadMs } from './player.ts';
import { RecommendationState, priorRecommendation, type RecommendChoice } from './recommend.ts';
import { RtfWindow, RTF_MIN_LINES, shouldRecordRtf } from './rtf-stats.ts';
import { RvcLink, type RvcProbe } from './rvc-link.ts';
import { HIP_CACHE_FILE, SovitsServer, miopenFallbackMode, savedMiopenMode, type MiopenFindMode, type ServerState } from './server.ts';
import { customVoiceOptions, registerCustomVoiceOptions } from './voice-options.ts';
import { promptLanguageOf, spokenReceipt, speechText, synthLangFor, ttsNoKaomoji, ttsPlain, ttsSafe } from './speech-text.ts';
import { isConnectionDrop, parseSpeechLang, parseWavHeader, streamingModeFor, synthesize, switchWeights, type PcmChunk, type SpeechLang, type SynthRequest } from './synth.ts';
import { SOVITS_TOOL_DECLS } from './tools.ts';
import { TrainerManager } from './trainer.ts';
import { isTranslateLang, translateTo } from './translate.ts';
import { DEFAULT_PRESET, isPreset, presetEmotions, presetFileLabel, presetLabel, presetRefId, VOICE_PRESETS, type VoicePreset } from './voices.ts';
import { installedBaseWeights, officialWeights, checkWeights, resolveTrained, sovitsVersion, type TrainedResult, type TrainedWeights } from './weights.ts';
import { readSeconds, staleSavedLine, wavBytes } from './wav.ts';

const ENV_PROMPT_FILES = {
  zh: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('./ENV_PROMPT.en.md', import.meta.url)),
};
/**
 * 固定模板入口：Link 声明按默认配置生成，不能让它随 `promptLanguage` 指向不同文件；
 * 真正正文由 `envPromptVars()` 按当前提示词语言渲染成 `sovits.prompt` 再代入这里。
 */
const ENV_PROMPT_TEMPLATE = fileURLToPath(new URL('./ENV_PROMPT.tpl.md', import.meta.url));

/** 当前引擎可用语音语言、目标语言与翻译/回退状态说明（环境提示词与工具描述共用；跨引擎通用）。 */
export function languageStatusLine(input: {
  promptLang: 'zh' | 'en';
  engine: 'local' | 'cloud' | 'none';
  softvoice: boolean;
  cloudProvider?: string;
  textLang: SpeechLang;
  autoTranslate: boolean;
  translateModel?: string;
}): string {
  const zh = input.promptLang === 'zh';
  let summary: string;
  if (input.engine === 'none') {
    summary = zh ? '当前语音引擎未启用（没有可用的目标语音语言）。' : 'The voice engine is currently disabled (no target speech language available).';
  } else if (input.engine === 'cloud') {
    const provider = input.cloudProvider && input.cloudProvider !== 'custom' ? input.cloudProvider : (zh ? '自定义' : 'custom');
    summary = zh
      ? `当前云端引擎（${provider}）沿用原有语言范围 auto/zh/yue/en/ja（以及单句 lang 覆盖的 ko），实际发音语种取决于所选厂商与音色；de/fr/es/it/ru/pt 仅 SoftVoice 可用。`
      : `The active cloud engine (${provider}) keeps the original language range auto/zh/yue/en/ja (plus per-line ko overrides), and the actual spoken language depends on the provider and chosen voice; de/fr/es/it/ru/pt are SoftVoice-only.`;
  } else if (input.softvoice) {
    summary = zh
      ? '当前引擎 SoftVoice（轻核语音）支持 10 种目标语音语言：中文、英语、日语、韩语、德语、法语、西班牙语、意大利语、俄语、葡萄牙语（zh/en/ja/ko/de/fr/es/it/ru/pt）；不支持粤语（yue）。'
      : 'The active engine is SoftVoice, supporting 10 target speech languages: zh/en/ja/ko/de/fr/es/it/ru/pt (Cantonese / yue is not supported).';
  } else {
    summary = zh
      ? '当前本地引擎（PyTorch / gsv.cpp）支持 auto/zh/yue/en/ja，以及单句 lang 覆盖的 ko；de/fr/es/it/ru/pt 仅 SoftVoice 可用。'
      : 'The active local engine (PyTorch / gsv.cpp) supports auto/zh/yue/en/ja plus per-line ko overrides; de/fr/es/it/ru/pt are SoftVoice-only.';
  }
  const target = input.textLang;
  const label = SPEECH_LANG_LABELS[target] ?? target;
  if (!isTranslateLang(target)) {
    return `${summary} ${zh ? `当前目标语言：${label}（直接照读 / 自动识别，不翻译）。` : `Current target language: ${target} (read as-is / auto-detected, no translation).`}`;
  }
  if (input.autoTranslate) {
    const model = (input.translateModel ?? '').trim() || 'OpenAI-compatible';
    return `${summary} ${zh
      ? `当前目标语言：${label}；翻译模型已就绪（${model}）：合成前先翻译（气泡文字不变），失败时回退按原文语言朗读。`
      : `Current target language: ${target}; a translation model is ready (${model}): lines are translated before synthesis (bubble text unchanged), and failures fall back to the original text in its source language.`}`;
  }
  return `${summary} ${zh
    ? `当前目标语言：${label}；翻译模型未配置：需要翻译时请直接按目标语言写 sovits_speak 的 text，否则按原文语言朗读。`
    : `Current target language: ${target}; no translation model is configured: write the sovits_speak text directly in the target language, or the original line is spoken in its detected source language.`}`;
}

/** `sovits_speak` 的完整工具描述：静态声明 + 当前配置/情绪规则；默认配置也与 describe.json 一致。 */
export function speakToolDescription(input: {
  textLang: SpeechLang;
  autoTranslate: boolean;
  softvoice: boolean;
  shareAudio: boolean;
  channelVoice: boolean;
  emotionNames: readonly string[];
  /** true = 当前云端引擎生效的是 Breeze Blue，可用 instruction 逐句覆盖表演指令。 */
  breezeCloud?: boolean;
  /** 当前引擎可用语言、目标语言与翻译/回退状态（languageStatusLine 生成；默认配置下也应传入以对齐 describe）。 */
  languageStatus?: string;
}): string {
  const speak = SOVITS_TOOL_DECLS[0]!;
  const lang = languageWords('en', input.textLang, input.autoTranslate);
  const softvoiceLimit = input.softvoice
    ? ' SoftVoice speaks 10 languages: zh, en, ja, ko, de, fr, es, it, ru and pt (Cantonese / yue is rejected — switch back to PyTorch for it). Under auto, each clause chooses kana→Japanese, Hangul→Korean, Han→Chinese, Latin→English; de/fr/es/it/ru/pt are explicit-only.'
    : '';
  // 补一句附件用法：模型才知道把回执里的 [blob …] 句柄填给别的发送工具。
  // 开了「交给其他插件」时整句都回附件；没开时 silent: true 也回，够旧 QQ 插件取语音条。
  const share = input.shareAudio
    ? " The result also carries the whole line as an audio attachment: pass that [blob …] handle to another plugin's send tool (the QQ Bot plugin's qqbot_send_message voice parameter, or the old plugin's qq_draft voice) to deliver the same audio. Pass silent: true for a line meant for such a channel, so it is not played on this computer."
    : input.channelVoice
      ? ''
      : " A line spoken with silent: true also comes back as an audio attachment: hand its [blob …] handle to a plugin's voice parameter (qqbot_send_message or qq_draft, for example).";
  // 旧 QQ 插件（qq-final / NapCat）自己合成语音：走 qq_send 时别调本工具，改传 voice=true。
  const channel = input.channelVoice
    ? " When you reply through the old QQ plugin's qq_send, do not call this tool: pass voice=true in that same qq_send call instead, and it speaks with this same voice through the local voice API. This rule does not apply to qqbot_send_message — follow the QQ Bot instruction instead. That still holds when the person asks for voice or asks you to try again — do not skip it because you once said that channel was broken."
    : '';
  const emotionPart = input.emotionNames.length
    ? ` Available emotions (optional, pass as emotion only when the line clearly acts out a feeling; omit when unsure): ${input.emotionNames.join(' / ')}.`
    : '';
  const instructionPart = input.breezeCloud
    ? ' Breeze Blue (cloud) is speaking: you may pass instruction with a short performance direction (tone, emotion, delivery) written in the same language as the line, up to 1000 characters. It overrides the panel default for this line only; omit it to use the panel default.'
    : '';
  const statusPart = input.languageStatus ? ` ${input.languageStatus}` : '';
  return `${speak.description} Speech language: ${lang.name} — ${lang.rule}${softvoiceLimit}${share}${channel}${emotionPart}${instructionPart}${statusPart}`;
}

/** 与框架一致的模板替换：只替换已声明变量；空值取 `{{name | 缺省文案}}` 或空串。 */
function renderEnvPrompt(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}/g, (whole, name: string, fallback?: string) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) return whole;
    const value = vars[name] ?? '';
    if (value !== '') return value;
    return fallback === undefined ? '' : fallback.trim();
  });
}


/** 包内预设参考音频的路径特征：`assets/voices/<名>.wav`，含分语言的 `dfy.zh.wav` / `dfy.en.wav`。 */
const PRESET_PATH = /[\\/]assets[\\/]voices[\\/][^\\/]+\.wav$/i;
/** 随包预设参考音频目录；gsv.cpp 启动时要作为 `--allow-path` 放行。 */
const PRESET_VOICE_DIR = fileURLToPath(new URL('../assets/voices', import.meta.url));
/** ROCm 档 FAST 失败后切 HYBRID 的记忆文件；按 gfx 区分，换卡自动失效。 */
const MIOPEN_MODE_FILE = 'rocm-miopen.json';

/**
 * 预设音色在这个语音语言下的参考文件；没有对应语言的参考（或文件缺失）时回退到预设的默认语言。
 */
const presetFiles = (id: VoicePreset, textLang: SpeechLang): { audio: string; text: string } => {
  const langs: SpeechLang[] = textLang === 'auto' ? ['auto'] : [textLang, 'auto'];
  let fallback: { audio: string; text: string } | null = null;
  for (const lang of langs) {
    const name = presetRefId(id, lang);
    const files = {
      audio: fileURLToPath(new URL(`../assets/voices/${name}.wav`, import.meta.url)),
      text: fileURLToPath(new URL(`../assets/voices/${name}.txt`, import.meta.url)),
    };
    fallback ??= files;
    if (existsSync(files.audio) && existsSync(files.text)) return files;
  }
  return fallback!;
};

/** 包内任意参考文件（预设情绪用）：`assets/voices/<name>.wav|.txt`。 */
const presetAsset = (name: string, ext: 'wav' | 'txt'): string =>
  fileURLToPath(new URL(`../assets/voices/${name}.${ext}`, import.meta.url));

const emotionFeatureCache = (audio: string): string =>
  join(dirname(audio), `${basename(audio, extname(audio))}.features.json`);

/** 一条可用的情绪参考；预设（只读）与自定义（可编辑）统一成这个形状。 */
export interface EmotionView {
  id: string;
  name: string;
  audio: string;
  text: string;
  editable: boolean;
}

/** 当前音色解析后的参考：`preset` 是预设 id 或自定义音色 id；手填路径时为 null。 */
interface VoiceRef { audio: string; text: string; preset: string | null; emotion: string | null }

/** 翻译/回退后的实际朗读计划：真正念的文本、实际送入引擎的语言、是否发生了翻译。 */
interface SpeechPlan { text: string; lang: SpeechLang; translated: boolean }

/** SoftVoice 请求只保留文本、解析后的语言与情绪参考 id，不带 GPT-SoVITS 参考/采样字段。 */
interface SoftvoiceLineRequest { text: string; textLang: SpeechLang; softvoice: true; emotion?: string }
type LineRequest = SynthRequest | SoftvoiceLineRequest;
type LineChunk = PcmChunk & { retried?: boolean; cacheHit?: boolean };

/**
 * 预热一句：只热当前语音语言的文本前端。以前中英日各来一句,但中文那句会把 BERT(约 622 MB)拉进显存,
 * 日语/英语用户白占;现在按需加载,切到中文后的第一句会多等一会儿。
 */
const WARMUP_TEXT: Record<SpeechLang, string> = {
  zh: '你好。', yue: '你好，唔該晒。', en: 'Hello.', ja: 'こんにちは。', ko: '안녕하세요.', auto: '你好，Hello。',
  de: 'Hallo.', fr: 'Bonjour.', es: 'Hola.', it: 'Ciao.', ru: 'Привет.', pt: 'Olá.',
};

/** 气泡比上一声还新时说明模型把顺序倒过来了，气泡已经在台上；再老就不算这句的气泡。 */
const BUBBLE_FRESH_MS = 60_000;

/** gsv.cpp 的采样参数：V5 turbo 是 4 步 / cfg 0；v5dev 需要 32 步 / 1.3，留给以后按 voice 细化。 */
const GSV_SAMPLE_STEPS = 4;
const GSV_CFG_RATE = 0;

/** 开着「交给其他插件」时等整句音频的上限；超过就只回执文字，不附音频。 */
const SHARE_WAIT_MAX_MS = 45_000;

/** 本机点歌（`sovits_speak` 带 `【唱】`）等唱歌插件的上限：它要跑五段扩散。 */
const SING_PLAY_TIMEOUT_MS = 180_000;

/** 一句合成失败后的总尝试上限：原句 + 连接重试 + 去颜文字 + 去标点。 */
const MAX_TTS_ATTEMPTS = 4;

/** 低内存自动休眠的检查间隔：不要太频繁，避免内存瞬时波动误触发。 */
const LOW_MEMORY_POLL_MS = 15_000;

/** 等 `ms` 毫秒后给出 `null`，给一段等待加个上限。 */
const delayed = (ms: number): Promise<null> => new Promise((resolve) => {
  setTimeout(() => resolve(null), ms).unref();
});

/** 队列里的一句。`finish` 只在开启「交给其他插件」时由 `speak()` 提供。 */
interface QueuedLine {
  /** 去掉标记后的台词，也就是气泡里该出现的那一段。 */
  text: string;
  /** 真正送进合成器的文字：语音语言是可翻译目标语言（en/ja/ko 及 SoftVoice 的 de/fr/es/it/ru/pt）时可能是译文。 */
  spoken: string;
  at: number;
  /** true = 只合成不本机外放（这一句是发给别的渠道的）。 */
  silent: boolean;
  /**
   * 非 0 时在开播前检查这一光标之后有没有已经出现的 `pet_say` 气泡；值是 `sovits_speak`
   * 调用时的事件游标 + 1。只有 gsv.cpp 后端、本机外放、面板试听之外的句子才会带上它。
   * 现在只保留「已有气泡就直接放行」的判断，不再等未来的气泡。
   */
  bubbleFrom: number;
  /** 这一句开始出声（或失败、被清空、云端回执）时调用一次。 */
  started: () => void;
  /** 整句 PCM 就绪（或失败、被清空）时调用一次；`null` 表示这次没有音频。 */
  finish?: (wav: Buffer | null) => void;
  /** 情绪（id 或名字）：入队时记下，播出时按**当时的音色**解析；找不到就回退基础参考。 */
  emotion?: string;
  /** 试听用：即使自动开关关着也尊重这个情绪。 */
  forceEmotion?: boolean;
  /** 试听另一音色/直接指定参考时用；有它就绕过当前音色。 */
  ref?: { audio: string; text: string };
  /** 单句语言覆盖（`sovits_speak` / HTTP 接口的 `lang`）；不填沿用全局语音语言。 */
  lang?: SpeechLang;
  /** 云端单句表演指令覆盖（`sovits_speak` 的 `instruction`，仅 Breeze 生效）；不填用面板默认。 */
  instruction?: string;
}

/**
 * 合成日志里的短指纹：字数、前 40 字与 8 位哈希。同一句被念两遍时，靠它区分
 * 「一次调用里文本重复」和「模型调了两次」——两条日志字数正常、哈希相同才是后者。
 */
export function speechFingerprint(text: string): { chars: number; head: string; hash: string } {
  return {
    chars: [...text].length,
    head: [...text].slice(0, 40).join(''),
    hash: createHash('sha1').update(text).digest('hex').slice(0, 8),
  };
}

/** 交付这一句的音频；重复调用只生效一次。 */
const settleLine = (item: QueuedLine, wav: Buffer | null): void => {
  const done = item.finish;
  item.finish = undefined;
  done?.(wav);
};

/** 参考音频上传的大小上限：10 秒 48 kHz 立体声 PCM16 不到 2 MB,留足余量。 */
const VOICE_MAX_BYTES = 8 * 1024 * 1024;

/** 换权重要读盘并搬上显存，大文件几十秒;超时按失败处理，声音仍用刚换上的上一组。 */
const WEIGHT_SWITCH_TIMEOUT_MS = 180_000;

/** 自定义参考音频时长不合 api_v2 要求时的说明;量不出时长就交给服务端判断。 */
function referenceIssue(path: string): string | null {
  const seconds = readSeconds(path);
  if (seconds === null || (seconds >= REF_MIN_SECONDS && seconds <= REF_MAX_SECONDS)) return null;
  return `the reference audio is ${seconds.toFixed(1)} s, but GPT-SoVITS needs ${REF_MIN_SECONDS}–${REF_MAX_SECONDS} s`;
}

export const STATE_EVENT = 'gpt-sovits.state';

/** 「用这个目录」时用户点选的附加项；路径都会在服务端重新核对。 */
interface FolderPick {
  weights?: { gpt: string; sovits: string };
  /** 选中的参考音频路径。 */
  ref?: string;
}

/** 语音语言被切换时推给 bot；配置页写入不会通知 World，只能自己盯着。 */
export const LANGUAGE_EVENT = 'gpt-sovits.language';

/** 模型自主判断情绪开关或当前可用情绪变化时推给 bot；宿主不会因配置热改自动刷新工具表/前缀。 */
export const EMOTION_EVENT = 'gpt-sovits.emotions';

export interface GptSovitsWorldOptions {
  cfg: GptSovitsConfigSection;
  timezone: string;
  dataDir: string;
  /** 部署目录（含 config.json），用于给 QQ 插件一键写语音配置。 */
  botDir: string;
  runtimesRoot: () => string;
  modelsRoot: () => string;
  persist(patch: DeepPartial<GptSovitsConfigSection>): void;
  /** 部署级密钥读取器（框架 `WorldContext.secret`，读部署 `.env`）；未注入时翻译模型的密钥读不到。 */
  secret?: (name: string) => string;
  /** 部署级密钥写入器（框架 `WorldContext.storeSecret`）；云端主密钥生成后经它交回 Core。 */
  storeSecret?: (name: string, value: string) => void;
}

/** Cortico 0.3.0 起宿主可选提供；0.2.x 没有，调用前按可选链判断。 */
type CompatibleHost = WorldHost & {
  refreshPrefix?: () => Promise<void>;
  coreApi?: () => { url: string; headers: Record<string, string> } | null;
};

/** `GET /api/config` 里的一个配置组条目（3.0 公开接口）。 */
interface CoreConfigGroupEntry {
  group: { id: string; schema?: { properties?: Record<string, unknown> } };
  values: Record<string, unknown>;
}

type Backend =
  | { kind: 'remote'; url: string }
  | { kind: 'own'; dir: string }
  | { kind: 'managed'; dir: string };

/**
 * 用户有没有手动调过播放预缓冲：非 0 一律算；写成 0（明确关闭）也能从部署 config.json
 * 里看出这个键存在。没写过就按档位给默认值，不覆盖用户的选择。
 */
function playbackLeadWasSet(cfg: GptSovitsConfigSection, botDir: string, checkFile = true): boolean {
  if (cfg.playbackLeadSet === true) return true;
  if (typeof cfg.playbackLead === 'number' && cfg.playbackLead > 0) return true;
  if (!checkFile) return false;
  try {
    const raw = JSON.parse(readFileSync(join(botDir, 'config.json'), 'utf8')) as {
      worlds?: Record<string, { playbackLead?: unknown }>;
    };
    return raw.worlds?.[GPT_SOVITS_ID]?.playbackLead !== undefined;
  } catch {
    return false;
  }
}

/**
 * 配置字段的 `x-options` 解析。definition.ts 的 `configOptions` 与自定义配置页共用这一份，
 * 少一个 case 就会退化成手填输入框（模型版本与音频后端就踩过这个坑）。
 */
export function panelOptionsFor(kind: unknown, language: Language, langScope: TextLanguageScope = 'base'): Array<{ value: string; label: string }> | undefined {
  switch (kind) {
    case VOICE_OPTIONS:
      return [
        ...VOICE_PRESETS.map((id) => ({ value: id, label: `${presetLabel(id, language)} · ${presetFileLabel(id)}` })),
        ...customVoiceOptions(),
      ];
    case TEXT_LANGUAGE_OPTIONS:
      return textLanguageOptions(language, langScope);
    case PLAYBACK_MODE_OPTIONS:
      return playbackModeOptions(language);
    case PROMPT_LANGUAGE_OPTIONS:
      return promptLanguageOptions();
    case TIER_OPTIONS:
      return tierOptions(language);
    case LOCAL_BACKEND_OPTIONS:
      return localBackendOptions(language);
    case MODEL_VERSION_OPTIONS:
      return modelVersionOptions(language);
    case AUDIO_BACKEND_OPTIONS:
      return audioBackendOptions(language);
    case DEVICE_OPTIONS:
      try {
        return [{ value: '', label: systemDeviceLabel(language) }, ...listOutputDevices().map((d) => ({ value: d.name, label: d.name }))];
      } catch {
        return [{ value: '', label: systemDeviceLabel(language) }];
      }
    default:
      return undefined;
  }
}

export class GptSovitsWorld implements World {
  readonly id = GPT_SOVITS_ID;
  private log: Logger = console as unknown as Logger;
  /** 最近日志消息（仅消息文本，不含参数里的文本/密钥；诊断包用）。 */
  private recentLogs: string[] = [];
  private readonly runtime: RuntimeJob;
  private readonly weights: WeightsJob;
  private server: SovitsServer;
  /** gsv.cpp 加速后端（实验，仅 V5）；只在 localBackend = gsv-cpp 时使用。 */
  private gsv: GsvCppServer;
  /** gsv.cpp 一键包的下载/安装任务。 */
  private readonly gsvJob: GsvJob;
  /** SoftVoice 轻核语音后端（实验，Windows + Vulkan）；只在 localBackend = softvoice 时使用。 */
  private softvoice: SoftvoiceServer;
  /** SoftVoice 完整运行时的托管下载/安装任务。 */
  private readonly softvoiceJob: SoftvoiceJob;
  private readonly softvoicePortableJob: SoftvoiceJob;
  /** SoftVoice 目录探测结果缓存（面板每秒轮询，5 秒内复用）。 */
  private softvoiceReportCache: { root: string; at: number; report: SoftvoiceRuntimeReport } | null = null;
  /** 正在切换 SoftVoice 音色：拒绝新句，避免排进旧/新音色。 */
  private softvoiceSwitching = false;
  private softvoicePendingVoiceKey: string | null = null;
  private softvoiceLastSwitchError: string | null = null;
  /** 随包预设音色（dfy）元数据缓存；首次访问时复制到 dataDir。 */
  private softvoicePresetCache: SoftvoicePackMeta[] | null = null;
  /** 当前 worker 实际运行的 spec；用于配置变更时比较指纹并按需重载。 */
  private softvoiceRunningSpec: SoftvoiceStartSpec | null = null;
  /** 最近一次重载失败的目标指纹，避免配置页轮询反复重试同一个失败 spec。 */
  private softvoiceFailedSpec: string | null = null;
  private softvoiceReconcileTimer: NodeJS.Timeout | undefined;
  private softvoiceReloading = false;
  /** 本次 gsv.cpp 启动时放行的参考音频目录；换到未放行的目录要重启服务。 */
  private gsvAllowedDirs = new Set<string>();
  /** gsv.cpp 目录探测结果缓存；面板每秒轮询，没必要每次都 readdir。 */
  private gsvReportCache: { root: string; at: number; report: GsvReport } | null = null;
  /** 推理设备列表缓存（面板每秒轮询；异步后台刷新，不阻塞读取）。 */
  private softvoiceDevicesCache: { root: string; at: number; devices: SoftvoiceDeviceInfo[]; problem: string | null } | null = null;
  private softvoiceDevicesPending = false;
  private gsvDevicesCache: { root: string; at: number; devices: GsvDeviceInfo[] } | null = null;
  private gsvDevicesPending = false;
  private nvidiaDevicesCache: { at: number; devices: NvidiaDevice[] } | null = null;
  private readonly player: Player;
  private readonly queue: QueuedLine[] = [];
  private pumping = false;
  private current: AbortController | null = null;
  /** 当前这一句的唤醒回调：hush 打断时立刻结束 `sovits_speak` 的等待，不依赖合成端是否响应 abort。 */
  private currentStart: (() => void) | null = null;
  /** 音频已写进播放器、正等前面排队的句子播完再出声的唤醒回调；hush/停止时一起放行。 */
  private readonly pendingStarts = new Set<() => void>();
  private warming = false;
  private warmed = false;
  /** 最近一次真正写进声卡的时刻；气泡比它新，说明这句的气泡已经先显示了。 */
  private lastSoundAt = 0;
  private lastError: string | null = null;
  /** 最近一句真正送进合成器的文字：翻译模式下这里是译文，和气泡本来就不同。 */
  private lastSpoken: { text: string; translated: boolean; at: string } | null = null;
  /** 译文缓存：key = 目标语言 + 原文；最多 200 条（FIFO/LRU），改翻译配置时清空。 */
  private readonly translationCache = new Map<string, string>();
  private cuda: boolean | null = null;
  /** AMD 显卡的探测结果：只有在官方 ROCm 支持矩阵里才走 ROCm 档。 */
  private amd: AmdProbe = { kind: 'none' };
  /** 没检测到 NVIDIA 时的显卡厂商，只用来把「为什么走 CPU / ROCm 档」说清楚。 */
  private gpu: GpuVendor | null = null;
  /** WMI 显卡探测是否成功；失败时 `gpu: null` 不代表没有独显，面板要提示手动选档。 */
  private gpuProbe: 'ok' | 'failed' = 'ok';
  private gpuProbeError: string | null = null;
  /** 「已安装模型」的体积扫描结果；面板不是每秒都量，1 分钟内的重复请求直接复用。 */
  private usageCache: { at: number; data: UsageState } | null = null;
  private stopped = false;
  private host: WorldHost | null = null;
  /** World 启动后到本机服务第一次就绪或失败之间。 */
  private launching = false;
  /** 上一次用事件报给 bot 的可用性。 */
  private announced: boolean | null = null;
  /** 自定义参考音频时长不合要求时的说明,由 `voice()` 写入。 */
  private voiceIssue: string | null = null;
  /** 情绪回退告警去重键（文件丢了/时长不合规），同名只打一次。 */
  private readonly warnedEmotions = new Set<string>();
  /** 切音色后延迟预热情绪工作集，避免和正在播的句子抢推理。 */
  private emotionWarmTimer: NodeJS.Timeout | undefined;
  /** 权重分片上传的临时文件（浏览器拖拽拿不到路径，只能传字节）。 */
  private readonly weightUploads = new Map<string, { file: string; bytes: number }>();
  /** 已经让服务加载的权重签名;配置变了就地换，不必重启。 */
  private appliedWeights = '';
  /** 服务启动时用的底模版本：版本变了只能重启，热换权重换不了底座。 */
  private appliedVersion: ModelVersion | null = null;
  /** 服务此刻实际加载的权重(内置或自备)；换失败时用它退回去。 */
  private appliedTarget: TrainedWeights | null = null;
  /** 切换失败的签名，同一条配置不重复试。 */
  private weightsFailed = '';
  /** 上一次告诉 bot 的语音语言；配置变了就推事件。 */
  private appliedTextLang: SpeechLang | null = null;
  /** 上一次告诉 bot 的自动情绪状态（开关 + 可用情绪名），用来检测热改。 */
  private appliedEmotion: { on: boolean; sig: string } | null = null;
  /** 上一次工具表/环境提示词依赖的配置指纹；变了才请 0.3.0 宿主重建前缀（老宿主跳过）。 */
  private appliedPrefixSig: string | null = null;
  /** 读不到的部署密钥名（Link 本体里未声明的动态变量名会抛错）；同一名字只告警一次。 */
  private readonly warnedSecrets = new Set<string>();
  /** 上次 stop 时缓存的外部状态快照；`shutdownVerification()` 只读它，不再访问外部。 */
  private shutdownSnapshot: {
    service: 'stopped' | 'absent' | 'external' | 'live';
    http: 'closed' | 'absent' | 'live';
  } | null = null;
  /** 最近一次渲染 WebUI 的界面语言，配置分类页据此取字段标题。 */
  private uiLanguage: Language = 'zh';
  private langTimer: NodeJS.Timeout | undefined;
  /** 闲置停服的定时器，以及服务是否已因闲置停下（下一句自动唤醒）。 */
  private idleTimer: NodeJS.Timeout | undefined;
  private sleeping = false;
  private sleepReason: 'idle' | 'low-memory' | null = null;
  /** 低内存自动休眠的定时检查器。 */
  private memoryTimer: NodeJS.Timeout | undefined;
  /** 用户在面板手动点了「停止」：桌宠 / 对话页的调用默认不覆盖这个意图。 */
  private serviceHeld = false;
  /** 正在替换运行时：先停服，替换期间禁止任何自动/按需拉起。 */
  private maintaining = false;
  /** 给其他插件取音频的本地 HTTP 接口；配置关着时为 null。 */
  private httpTts: HttpTtsHandle | null = null;
  /** 接口上一次没起来的原因，面板原样告诉用户（端口被占是最常见的一种）。 */
  private httpApiIssue: { kind: 'port' | 'failed'; port: number; detail: string } | null = null;
  /** 正在启动接口，避免面板连续保存时重复 bind。 */
  private httpApiStarting = false;
  /** 当前监听实际用的令牌；面板改了令牌要重绑才生效。 */
  private httpTokenInUse = '';
  /** 正在进行的启动+预热，避免休眠唤醒与面板按钮同时启动两次。 */
  private startingServer: Promise<void> | null = null;
  /** 训练页管理器，懒建；面板点开才起。 */
  private trainerManager: TrainerManager | null = null;
  /** 出口变声：交给其他插件的音频再过一遍本机 RVC。 */
  private readonly rvc: RvcLink;
  /** 云端密钥（AES-GCM 密文 + `.env` 主密钥）。 */
  private readonly cloudKeys: CloudKeyStore;
  /** 三个本地后端各自的实测窗口（只存内存）：估预缓冲、状态卡与引擎推荐都用它。 */
  private readonly rtfWindows: Record<'torch' | 'gsv-cpp' | 'softvoice', RtfWindow> = {
    torch: new RtfWindow(), 'gsv-cpp': new RtfWindow(), softvoice: new RtfWindow(),
  };
  /** 服务刚起 / 闲置停服后第一句是冷启动，不进实测窗口。 */
  private statsColdStart = true;
  /** 本次会话的引擎推荐：先验 → 实测最多改一次，之后锁定。 */
  private readonly recommendation = new RecommendationState();
  /** 推荐上下文（引擎/本地后端/SoftVoice 可用性/音色）；变化时重置推荐，避免跨引擎或跨音色锁死。 */
  private recommendContext = '';

  constructor(private readonly opts: GptSovitsWorldOptions) {
    this.runtime = new RuntimeJob(opts.runtimesRoot, () => this.tier(), async () => {
      // 下载/解压时服务可以继续跑；真正替换目录前必须停掉，否则 Windows 会锁住 runtime/。
      this.maintaining = true;
      this.hush();
      if (this.startingServer) await this.startingServer.catch(() => { /* 启动失败也要继续停服 */ });
      await this.server.stop();
      // taskkill 返回后给 Windows 一点时间释放文件句柄。
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    this.weights = new WeightsJob(opts.modelsRoot, () => this.version(), () => officialVoice(this.cfg.voice.preset)?.files ?? [], () => opts.dataDir);
    this.server = new SovitsServer(this.log);
    this.gsv = new GsvCppServer(this.log);
    this.gsvJob = new GsvJob(() => opts.runtimesRoot(), async () => { this.hush(); await this.gsv.stop(); });
    this.softvoice = new SoftvoiceServer(this.log);
    this.softvoiceJob = new SoftvoiceJob(() => opts.runtimesRoot(), async () => { this.hush(); await this.softvoice.stop(); });
    this.softvoicePortableJob = new SoftvoiceJob(
      () => opts.runtimesRoot(),
      async () => { this.hush(); await this.softvoice.stop(); },
      'portable',
    );
    this.player = new Player({
      device: () => opts.cfg.outputDevice,
      backend: () => opts.cfg.audioBackend ?? 'auto',
      volume: () => opts.cfg.volume,
      log: { warn: (msg, meta) => this.log.warn(msg, meta), info: (msg, meta) => this.log.info(msg, meta) } as Logger,
    });
    this.rvc = new RvcLink(() => opts.cfg.rvc, () => this.log);

    this.cloudKeys = new CloudKeyStore({
      dataDir: opts.dataDir,
      // 旧配置的主密钥可能还在这些位置的 .env 里；只读来迁移，新生成的交给宿主 storeSecret。
      envFiles: [join(opts.dataDir, '..', '..', '.env'), join(opts.dataDir, '..', '.env'), join(opts.dataDir, '.env')],
      secret: (name) => this.readHostSecret(name),
      storeSecret: opts.storeSecret,
      log: (msg, meta) => this.log.info(msg, meta),
    });
    registerCustomVoiceOptions(() => (this.cfg.voices ?? []).map((v) => {
      // 选项名自带状态、音频文件名与台本片段：下拉每次点开都重新拉取，不看下面字段也能确认配了什么。
      const missing = [!v.audio ? '缺音频' : '', !v.text ? '缺台本' : ''].filter(Boolean);
      const mark = missing.length ? `（${missing.join('、')}）` : ' ✓';
      const file = v.audio ? ` · ${v.audio.split(/[\\/]/).pop()}` : '';
      const chars = [...v.text.trim()];
      const snippet = chars.length ? ` · ${chars.slice(0, 12).join('')}${chars.length > 12 ? '…' : ''}` : '';
      return { value: v.id, label: `${v.name || UNNAMED_VOICE}${mark}${file}${snippet}` };
    }));
  }

  private get cfg(): GptSovitsConfigSection {
    return this.opts.cfg;
  }

  /** 生效的推理档；显式选择照用，`auto` 的优先级见 `pickTier`。 */
  tier(): Tier {
    const picked = pickTier(this.cfg.tier, this.cuda === true, this.amd);
    // ROCm 运行时还没上传时，自动档不能把 A 卡用户留在装不了的档上（显式选了就照用户的意思）。
    return picked === 'rocm' && this.cfg.tier === 'auto' && RUNTIME_ASSETS.rocm.bytes === 0 ? 'cpu' : picked;
  }

  /** 生效的底模版本：配置显式选了就照它，`auto` 跟档位；CPU 档一律 v2ProPlus。 */
  version(): ModelVersion {
    return resolveModelVersion(this.cfg.voiceModel ?? 'auto', this.tier());
  }

  /** 面板里的原始选择：`none` = 显式停用语音；`null` = 还没选（新装默认，按本地走）；老配置的 local/cloud 都算已选。 */
  private engineSelected(): 'local' | 'cloud' | 'none' | null {
    return this.cfg.ttsEngine === 'cloud' ? 'cloud'
      : this.cfg.ttsEngine === 'local' ? 'local'
        : this.cfg.ttsEngine === 'none' ? 'none' : null;
  }

  /** 合成用引擎：没选时按本地走，与 0.6.x 的默认一致，免得还没选就发不出声；显式 `none` 原样透传。 */
  private engine(): 'local' | 'cloud' | 'none' {
    return this.engineSelected() ?? 'local';
  }

  /** 本地后端：PyTorch 原版、gsv.cpp 加速（实验，仅 V5），或 SoftVoice 轻核语音（实验，Windows）。 */
  private localBackend(): 'torch' | 'gsv-cpp' | 'softvoice' {
    return normalizeLocalBackend(this.cfg.localBackend);
  }

  /** 只有「本地 + gsv.cpp」才走加速链路；云端与 PyTorch 分支完全不受影响。 */
  private gsvActive(): boolean {
    return this.engine() === 'local' && this.localBackend() === 'gsv-cpp';
  }

  /** 只有「本地 + SoftVoice」才走轻核语音链路；其他引擎完全不受影响。 */
  private softvoiceActive(): boolean {
    return this.engine() === 'local' && this.localBackend() === 'softvoice';
  }

  /** 生效的 SoftVoice 运行时目录：配置优先；否则托管完整版优先，其次托管便携版。 */
  private softvoiceRuntimeDir(): string {
    const configured = (this.cfg.softvoiceDir ?? '').trim();
    if (configured) return configured;
    if (this.softvoiceJob.status().phase === 'ready') return this.softvoiceJob.dir();
    return this.softvoicePortableJob.status().phase === 'ready' ? this.softvoicePortableJob.dir() : '';
  }

  /** 只检查托管完整目录（供面板区分「完整版已装」与「便携版已装」）。 */
  private softvoiceFullReport(): SoftvoiceRuntimeReport | null {
    const root = this.softvoiceJob.dir();
    return existsSync(root) ? inspectSoftvoiceRuntime(root) : null;
  }

  /** 只检查托管便携目录。 */
  private softvoicePortableReport(): SoftvoiceRuntimeReport | null {
    const root = this.softvoicePortableJob.dir();
    return existsSync(root) ? inspectSoftvoiceRuntime(root) : null;
  }

  /** SoftVoice 目录探测；缓存 5 秒，面板每秒轮询时不反复扫目录。 */
  private softvoiceReport(): SoftvoiceRuntimeReport | null {
    const root = this.softvoiceRuntimeDir();
    if (!root) return null;
    const now = Date.now();
    if (this.softvoiceReportCache && this.softvoiceReportCache.root === root && now - this.softvoiceReportCache.at < 5000) {
      return this.softvoiceReportCache.report;
    }
    const report = inspectSoftvoiceRuntime(root);
    this.softvoiceReportCache = { root, at: now, report };
    return report;
  }

  /** 当前配置选中的 SoftVoice 音色 key；空 = 内置；已退役的预设 key 视作内置。 */
  private softvoiceVoiceKey(): string {
    const key = (this.cfg.softvoiceVoiceId ?? '').trim();
    return isRetiredSoftvoicePresetKey(key) ? '' : key;
  }

  /** 当前选中的自建音色包或随包预设（内置或无效返回 null）。 */
  private softvoicePack(): SoftvoicePackMeta | null {
    const key = this.softvoiceVoiceKey();
    if (!key) return null;
    this.softvoicePresets();
    return readSoftvoicePack(this.opts.dataDir, key);
  }

  /** 随包内置预设（dfy）；首次调用把包复制到 dataDir、清理已退役 female/male/xll 残留并修正配置。 */
  private softvoicePresets(): SoftvoicePackMeta[] {
    if (this.softvoicePresetCache === null) {
      this.softvoicePresetCache = listSoftvoicePresets(this.opts.dataDir);
      const retired = new Set<string>(RETIRED_SOFTVOICE_PRESET_KEYS);
      if (retired.has((this.cfg.softvoiceVoiceId ?? '').trim())) {
        this.opts.persist({ softvoiceVoiceId: '' });
      }
      const emotions = this.cfg.emotions ?? [];
      const removed = emotions.filter((e) => retired.has((e.voice ?? '').trim()));
      if (removed.length) {
        for (const e of removed) {
          try { rmSync(e.audio, { force: true }); } catch { /* 忽略清理失败 */ }
        }
        this.opts.persist({ emotions: emotions.filter((e) => !retired.has((e.voice ?? '').trim())) });
      }
    }
    return this.softvoicePresetCache;
  }

  private softvoicePackIssue(): string | null {
    const key = this.softvoiceVoiceKey();
    if (!key) return null;
    this.softvoicePresets();
    try {
      readSoftvoicePack(this.opts.dataDir, key);
      return null;
    } catch (err) {
      return `音色包不可用：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /**
   * 推荐用 SoftVoice 可用性：平台支持（Windows / macOS Apple Silicon）+ 完整运行时检查通过 + 当前音色可用。
   * 不启动 worker、不猜硬件性能；只表示「用户装好且能跑」，推荐文案也提示需实测。
   */
  private softvoiceAvailable(): boolean {
    if (!softvoicePlatformSupported()) return false;
    const root = this.softvoiceRuntimeDir();
    if (!root) return false;
    const report = this.softvoiceReport();
    if (report?.ok !== true) return false;
    if (report.speechOnly && this.softvoiceVoiceKey()) return false;
    return this.softvoicePackIssue() === null;
  }

  /** 按 §6.2 规则逐段早校验语言：speak/API 在入队或拉起 worker 前就拒绝不支持的 yue/ko。 */
  private validateSoftvoiceLanguages(text: string, lineLang: SpeechLang): void {
    const setting = synthLangFor(text, lineLang);
    softvoiceLangFor(text, setting);
    for (const piece of splitSoftvoiceText(text)) softvoiceLangFor(piece, setting);
  }

  /** 非 SoftVoice 引擎（PyTorch / gsv.cpp / 云端）不接受仅 SoftVoice 支持的 6 种显式语言。 */
  private assertEngineLanguage(text: string, lineLang: SpeechLang): void {
    if (this.softvoiceActive()) return;
    const engine = this.engine();
    if (engine !== 'local' && engine !== 'cloud') return;
    const setting = synthLangFor(text, lineLang);
    if (!(SOFTVOICE_ONLY_LANGS as readonly string[]).includes(setting)) return;
    const label = SPEECH_LANG_LABELS[setting] ?? setting;
    throw new Error(`当前引擎不支持 ${label}；该语言仅在 SoftVoice（轻核语音）下可用，请切换引擎或改回 auto/zh/yue/en/ja/ko。`);
  }

  /**
   * SoftVoice 已配置且允许自动启动时提前拉起常驻 worker（启动阶段包含引擎预热），
   * 避免模型已选好却等到第一句台词才加载模型/首次编译，气泡出来后十几秒没声音。
   */
  private maybeAutoStartSoftvoice(): void {
    if (!this.softvoiceActive() || this.stopped) return;
    if (!this.cfg.autoStart || this.serviceHeld || this.sleeping) return;
    if (this.url() || this.launching || this.softvoiceSwitching || this.softvoiceReloading) return;
    if (!this.canStart()) return;
    void this.startServer().finally(() => { this.launching = false; });
  }

  /** 仅用于 playLine 形参的 SoftVoice 参考；SoftVoice 请求不会把参考 WAV 发给 worker。 */
  private softvoiceReference(): VoiceRef | null {
    const key = this.softvoiceVoiceKey();
    if (!key) return { audio: '', text: 'soft-child-design-2', preset: null, emotion: null };
    this.softvoicePresets();
    try {
      const pack = readSoftvoicePack(this.opts.dataDir, key);
      return { audio: pack.referencePath, text: pack.referenceText, preset: null, emotion: null };
    } catch {
      return null;
    }
  }

  private softvoiceCurrentVoiceKey(): string {
    return this.softvoiceVoiceKey() || 'builtin';
  }

  /** 这个 id 是不是 SoftVoice 的音色（内置 builtin、随包预设或自建音色包）。 */
  private isSoftvoiceVoiceKey(voiceId: string): boolean {
    if (!voiceId) return false;
    if (voiceId === 'builtin') return true;
    if (this.softvoicePresets().some((p) => p.key === voiceId)) return true;
    return listSoftvoicePacks(this.opts.dataDir).some((p) => p.key === voiceId);
  }

  private softvoiceEmotionManifestPath(voiceKey: string): string {
    return join(this.opts.dataDir, 'softvoice', 'emotions', voiceKey || 'builtin', 'manifest.json');
  }

  /** 把当前音色的情绪参考清单写到 dataDir（worker 启动时读取；不碰只读运行时/音色包源目录）。 */
  private writeSoftvoiceEmotionManifest(voiceKey: string): void {
    const key = voiceKey || 'builtin';
    const file = this.softvoiceEmotionManifestPath(key);
    const entries = emotionsOf(this.cfg.emotions ?? [], key)
      .filter((e) => existsSync(e.audio))
      .map((e) => ({ id: e.id, name: e.name, wav: e.audio, text: e.text }));
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ version: 1, emotions: entries }, null, 2)}\n`, 'utf8');
    } catch (err) {
      this.log.warn('写入 SoftVoice 情绪参考清单失败', { err: String(err), voiceKey: key });
    }
  }

  private softvoiceEmotionDigest(voiceKey: string): string {
    const key = voiceKey || 'builtin';
    const rows = emotionsOf(this.cfg.emotions ?? [], key).map((e) => {
      let stamp = 'missing';
      try {
        const s = statSync(e.audio);
        stamp = `${s.size}:${Math.round(s.mtimeMs)}`;
      } catch { /* 文件缺失 */ }
      return `${e.id}|${e.name}|${e.text}|${e.audio}|${stamp}`;
    });
    return createHash('sha1').update(rows.join('\n')).digest('hex');
  }

  private softvoiceEmotionFor(idOrName: string): EmotionView | null {
    if (this.softvoiceReport()?.speechOnly) return null;
    const key = this.softvoiceCurrentVoiceKey();
    return this.emotionFor(key, idOrName);
  }

  /** 当前 SoftVoice 手动选中的情绪 id（自动模式或已失效时为空）。 */
  private softvoiceSelectedEmotion(): string {
    if (this.cfg.emotionAuto || this.softvoiceReport()?.speechOnly) return '';
    const want = (this.cfg.voice.emotion ?? '').trim();
    if (!want) return '';
    const low = want.toLowerCase();
    const found = this.emotionRefs(this.softvoiceCurrentVoiceKey()).find(
      (e) => e.id.toLowerCase() === low || e.name.trim().toLowerCase() === low,
    );
    return found?.id ?? '';
  }

  /** 解析这一句 SoftVoice 要用的参考：manual 情绪 / 模型点名的情绪；找不到回退基础参考。 */
  private softvoiceVoiceFor(emotion?: string, force = false): VoiceRef | null {
    const base = this.softvoiceReference();
    if (!base) return null;
    if (this.softvoiceReport()?.speechOnly) return base;
    const manual = this.cfg.emotionAuto ? '' : this.softvoiceSelectedEmotion();
    const manualRef: VoiceRef = manual ? { ...base, emotion: manual } : base;
    const want = (emotion ?? '').trim();
    if (!want || (!this.cfg.emotionAuto && !force)) return manualRef;
    const found = this.softvoiceEmotionFor(want);
    if (!found) {
      this.log.warn('SoftVoice 情绪认不出，这一句用基础参考', { voice: this.softvoiceCurrentVoiceKey(), emotion: want });
      return manualRef;
    }
    return { ...base, emotion: found.id };
  }

  /** SoftVoice 不可用原因（只用于回执/状态；已激活且就绪时返回 null）。 */
  private softvoiceIssue(): string | null {
    const platformIssue = softvoicePlatformProblem();
    if (platformIssue) return platformIssue;
    if (this.softvoiceSwitching) return '正在切换 SoftVoice 音色，请稍后';
    const root = this.softvoiceRuntimeDir();
    if (!root) return '还没有选择 SoftVoice 完整运行时目录，也没有安装托管运行时';
    const report = this.softvoiceReport();
    if (!report || !report.ok) return report?.problem ?? 'SoftVoice 完整运行时不可用';
    if (report.speechOnly && this.softvoiceVoiceKey()) return '便携运行时只支持内置音色；请改用完整运行时，或切回内置音色';
    const packIssue = this.softvoicePackIssue();
    if (packIssue) return packIssue;
    return null;
  }

  private softvoiceReady(): boolean {
    return this.softvoiceActive() && this.softvoiceIssue() === null
      && this.softvoice.state().phase === 'ready' && this.warmed;
  }

  /** 生效的 gsv.cpp 目录：配置优先；没配但插件装好了就用安装目录。 */
  private gsvDir(): string {
    const configured = (this.cfg.gsvCppDir ?? '').trim();
    if (configured) return configured;
    return this.gsvJob.status().phase === 'ready' ? this.gsvJob.dir() : '';
  }

  /** gsv.cpp 目录探测；结果缓存 5 秒，面板每秒轮询时不反复扫目录。 */
  private gsvReport(): GsvReport | null {
    const root = this.gsvDir();
    if (!root) return null;
    const now = Date.now();
    if (this.gsvReportCache && this.gsvReportCache.root === root && now - this.gsvReportCache.at < 5000) {
      return this.gsvReportCache.report;
    }
    const report = inspectGsvDir(root);
    this.gsvReportCache = { root, at: now, report };
    return report;
  }

  /** 面板用 SoftVoice 设备列表：运行中优先取 worker health；否则读缓存并后台刷新。 */
  private softvoiceDevicesForPanel(): SoftvoiceDeviceInfo[] {
    const root = this.softvoiceRuntimeDir();
    if (!root) return [];
    const live = this.softvoice.snapshot().health?.devices;
    if (Array.isArray(live) && live.length) {
      this.softvoiceDevicesCache = { root, at: Date.now(), devices: live, problem: null };
      return live;
    }
    const cached = this.softvoiceDevicesCache;
    if (cached && cached.root === root) {
      if (Date.now() - cached.at > 60_000 && !this.softvoiceDevicesPending) this.refreshSoftvoiceDevices(root);
      return cached.devices;
    }
    if (!this.softvoiceDevicesPending) this.refreshSoftvoiceDevices(root);
    return [];
  }

  private refreshSoftvoiceDevices(root: string): void {
    this.softvoiceDevicesPending = true;
    void listSoftvoiceDevices(root).then((res) => {
      this.softvoiceDevicesPending = false;
      if (this.softvoiceRuntimeDir() !== root) return;
      this.softvoiceDevicesCache = { root, at: Date.now(), devices: res.devices, problem: res.problem };
    }).catch(() => { this.softvoiceDevicesPending = false; });
  }

  /** SoftVoice 设备下拉选项（配置页用；带缓存，同步探测一次）。 */
  private softvoiceDeviceOptions(language: Language): Array<{ value: string; label: string }> {
    const zh = language === 'zh' || language === 'zh-Hant';
    const root = this.softvoiceRuntimeDir();
    let devices: SoftvoiceDeviceInfo[] = [];
    if (root) {
      const cached = this.softvoiceDevicesCache;
      if (cached && cached.root === root) devices = cached.devices;
      else {
        const res = listSoftvoiceDevicesSync(root);
        this.softvoiceDevicesCache = { root, at: Date.now(), devices: res.devices, problem: res.problem };
        devices = res.devices;
      }
      const live = this.softvoice.snapshot().health?.devices;
      if (Array.isArray(live) && live.length) devices = live;
    }
    const options = [{ value: '', label: zh ? '自动（优先核显）' : 'Auto (prefer iGPU)' }];
    for (const d of devices) {
      const suffix = d.kind === 'integrated' ? (zh ? '（核显）' : ' (iGPU)') : d.kind === 'discrete' ? (zh ? '（独显）' : ' (dGPU)') : '';
      options.push({ value: d.name, label: `${d.name}${suffix}` });
    }
    const selected = (this.cfg.softvoiceDevice ?? '').trim();
    if (selected && !options.some((o) => o.value === selected)) {
      options.push({ value: selected, label: `${selected}${zh ? '（当前配置，未检测到）' : ' (configured, not detected)'}` });
    }
    return options;
  }

  /** 面板用 gsv.cpp 设备列表（异步后台刷新）。 */
  private gsvDevicesForPanel(): GsvDeviceInfo[] {
    const root = this.gsvDir();
    const exe = this.gsvReport()?.exe;
    if (!root || !exe) return [];
    const cached = this.gsvDevicesCache;
    if (cached && cached.root === root) {
      if (Date.now() - cached.at > 60_000 && !this.gsvDevicesPending) this.refreshGsvDevices(root, exe);
      return cached.devices;
    }
    if (!this.gsvDevicesPending) this.refreshGsvDevices(root, exe);
    return [];
  }

  /** 实际生效的 gsv 设备（自动模式解析为第一个 GPU；外部已有服务/未启动返回 null）。 */
  private gsvActualDevice(devices: readonly GsvDeviceInfo[] = this.gsvActive() ? this.gsvDevicesForPanel() : []): string | null {
    if (!this.gsvActive()) return null;
    const st = this.gsv.state();
    return resolveGsvActualDevice(st.device, devices, st.external === true);
  }

  private refreshGsvDevices(root: string, exe: string): void {
    this.gsvDevicesPending = true;
    void listGsvDevices(exe).then((devices) => {
      this.gsvDevicesPending = false;
      if (this.gsvDir() !== root) return;
      this.gsvDevicesCache = { root, at: Date.now(), devices };
    }).catch(() => { this.gsvDevicesPending = false; });
  }

  /** gsv.cpp 设备下拉选项（配置页用；同步调用 --list-devices 并缓存）。 */
  private gsvDeviceOptions(language: Language): Array<{ value: string; label: string }> {
    const zh = language === 'zh' || language === 'zh-Hant';
    const root = this.gsvDir();
    const exe = this.gsvReport()?.exe;
    let devices: GsvDeviceInfo[] = [];
    if (root && exe) {
      const cached = this.gsvDevicesCache;
      if (cached && cached.root === root) devices = cached.devices;
      else {
        devices = listGsvDevicesSync(exe);
        this.gsvDevicesCache = { root, at: Date.now(), devices };
      }
    }
    const options = [
      { value: 'vulkan', label: zh ? 'Vulkan（自动）' : 'Vulkan (auto)' },
      ...devices.map((d) => ({ value: `vulkan:${d.index}`, label: `GPU ${d.index} · ${d.name}` })),
      { value: 'cpu', label: zh ? 'CPU（很慢）' : 'CPU (very slow)' },
    ];
    const selected = normalizeGsvDevice(this.cfg.gsvCppDevice);
    if (!options.some((o) => o.value === selected)) {
      options.splice(options.length - 1, 0, { value: selected, label: `${selected}${zh ? '（未检测到）' : ' (not detected)'}` });
    }
    return options;
  }

  /** PyTorch 显式选择的 GPU 索引；空/非数字 = 自动。 */
  private torchDeviceIndex(): number | null {
    const raw = String(this.cfg.torchDevice ?? '').trim();
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }

  /** 缓存 30 秒的 NVIDIA 设备列表（nvidia-smi -L）。 */
  private nvidiaDevices(): NvidiaDevice[] {
    const now = Date.now();
    if (!this.nvidiaDevicesCache || now - this.nvidiaDevicesCache.at > 30_000) {
      this.nvidiaDevicesCache = { at: now, devices: listNvidiaDevicesSync() };
    }
    return this.nvidiaDevicesCache.devices;
  }

  /** 从 ROCm 探针缓存读取设备表（只有缓存命中且 gfx 一致才有）。 */
  private rocmDevices(): HipDevice[] {
    if (this.amd.kind !== 'supported') return [];
    try {
      return cachedHipDevices(readFileSync(join(this.opts.dataDir, HIP_CACHE_FILE), 'utf8'), this.amd.gpu.gfx) ?? [];
    } catch {
      return [];
    }
  }

  /** PyTorch 设备下拉选项（配置页用；按当前档位给 CUDA / ROCm 设备）。 */
  private torchDeviceOptions(language: Language): Array<{ value: string; label: string }> {
    const zh = language === 'zh' || language === 'zh-Hant';
    const options = [{ value: '', label: zh ? '自动（默认显卡）' : 'Auto (default GPU)' }];
    if (this.tier() === 'cuda') {
      for (const d of this.nvidiaDevices()) options.push({ value: String(d.index), label: `GPU ${d.index} · ${d.name}` });
    } else if (this.tier() === 'rocm') {
      for (const d of this.rocmDevices()) {
        options.push({ value: String(d.index), label: `GPU ${d.index} · ${d.name || d.arch}${d.name ? ` (${d.arch})` : ''}` });
      }
    }
    const selected = this.torchDeviceIndex();
    if (selected !== null && !options.some((o) => o.value === String(selected))) {
      options.push({ value: String(selected), label: `GPU ${selected}${zh ? '（当前配置，未检测到）' : ' (configured, not detected)'}` });
    }
    return options;
  }

  /** 生效的云端服务商：显式选的优先；空串按地址推断（老配置升级后行为不变）。 */
  private cloudSpec() {
    return resolveCloudProvider(this.cfg.cloudProvider ?? '', this.cfg.cloudBaseUrl);
  }

  /**
   * 面板展示的云端音色：用户清单优先，空时按已知服务商给默认（OpenAI → 官方 6 个）。
   * 接口不是 OpenAI 时，把「OpenAI 官方音色」标出来；这类 id 厂商很可能不认，需要在合成前就看得见。
   */
  private cloudVoiceOptions(): CloudVoice[] {
    const list = effectiveCloudVoices(this.cfg.cloudVoices, this.cfg.cloudBaseUrl, this.cfg.cloudVoiceId);
    if (isOpenAiBase(this.cfg.cloudBaseUrl)) return list;
    return list.map((v) => (OPENAI_VOICES.some((o) => o.id === v.id) ? { ...v, official: true } : v));
  }

  /** 实际请求用的音色 id：显式选过的优先，否则用清单第一个（默认清单里是 alloy）。 */
  private cloudVoiceId(): string {
    return effectiveCloudVoiceId(this.cfg.cloudVoiceId, this.cloudVoiceOptions());
  }

  /** 当前是不是在用内置默认清单（用户没维护清单、也没单独选过音色）。 */
  private usingDefaultCloudVoices(): boolean {
    return !(this.cfg.cloudVoices ?? []).length && !this.cfg.cloudVoiceId.trim() && defaultCloudVoices(this.cfg.cloudBaseUrl).length > 0;
  }

  /** 云端能不能接活：填了地址（Azure 是区域）、有可用音色（含默认）、密钥可解密。 */
  private cloudReady(): boolean {
    if (this.engine() !== 'cloud') return false;
    const spec = this.cloudSpec();
    if (spec.status === 'unsupported') return false;
    if (spec.id === 'azure') {
      if (!this.cfg.cloudRegion.trim()) return false;
    } else if (!this.cfg.cloudBaseUrl.trim()) return false;
    // V3（cluster 以 seed- 开头）用 X-Api-Key，不强制 appId；V1 仍需要。
    if (spec.id === 'volcengine' && !isVolcengineV3Cluster(this.cfg.cloudCluster) && !this.cfg.cloudAppId.trim()) return false;
    if (!this.cloudVoiceId()) return false;
    try {
      return !!this.cloudKeys.read();
    } catch {
      return false;
    }
  }

  /** 云端为什么没就绪（只用于回执，不抛错）。 */
  private cloudIssue(): string {
    const spec = this.cloudSpec();
    if (spec.status === 'unsupported') return `the provider (${spec.name}) cannot return a verifiable WAV`;
    if (spec.id === 'azure' && !this.cfg.cloudRegion.trim()) return 'the Azure region is empty';
    if (spec.id !== 'azure' && !this.cfg.cloudBaseUrl.trim()) return 'the cloud base URL is empty';
    if (spec.id === 'volcengine' && !isVolcengineV3Cluster(this.cfg.cloudCluster) && !this.cfg.cloudAppId.trim()) {
      return 'the Volcengine app ID is empty (only required for V1 clusters)';
    }
    if (!this.cloudVoiceId()) return 'no cloud voice is selected';
    try {
      this.cloudKeys.read();
      return 'the cloud key is missing';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * 面板「从服务商拉取清单」：成功就合并进清单并选中第一个；没有这个端点的服务商按失败说明，
   * 但保留现有清单，用户仍可手动添加。密钥只在这次请求里解密，错误文本已脱敏。
   * 拉取不再按台词语种过滤（音色自带发音语种，按语种筛会漏掉音色或直接被服务商拒绝）。
   */
  private async refreshCloudVoices(keyword = ''): Promise<PanelState | { text: string; failed: true }> {
    const t = panelText(this.uiLanguage);
    const spec = this.cloudSpec();
    if (!spec.voiceList) return { text: t.cloudProviderNoList, failed: true };
    let key = '';
    try { key = this.cloudKeys.read() ?? ''; } catch { /* 解不开按未设置处理 */ }
    if (!key) return { text: t.cloudVoicesNeedKey, failed: true };
    const search = keyword.trim();
    try {
      const fetched = await fetchCloudVoices(this.cfg.cloudBaseUrl, key, this.cfg.cloudTimeoutMs || 60_000, spec.id, this.cfg.cloudRegion, {
        keyword: search,
      });
      if (!fetched.length) return { text: t.cloudVoicesPullEmpty, failed: true };
      const merged: CloudVoice[] = [...(this.cfg.cloudVoices ?? [])];
      for (const v of fetched) {
        const at = merged.findIndex((x) => x.id === v.id);
        if (at < 0) merged.push(v);
        else merged[at] = { ...merged[at], ...v };
      }
      // 不截断条数；用户自建音色排到最前，避免被大量目录音色挤到后面。
      const kept = personalVoicesFirst(merged);
      const keep = kept.some((v) => v.id === this.cfg.cloudVoiceId);
      this.opts.persist({ cloudVoices: kept, ...(keep ? {} : { cloudVoiceId: kept[0]?.id ?? '' }) });
      return {
        ...this.panelState(),
        notice: {
          code: 'cloudVoicesPulled',
          count: fetched.length,
          kept: kept.length,
          total: merged.length,
          keywordMode: search ? (spec.pullSearchParam ? 'server' : 'local') : '',
        },
      };
    } catch (err) {
      return { text: t.cloudVoicesPullFailed(err instanceof Error ? err.message : String(err)), failed: true };
    }
  }

  /**
   * 用「我已经有 GPT-SoVITS 了」选中的目录：只改 `runtimeDir`（以及用户点选的那套权重/参考音频）。
   * 服务端重新检查一遍目录，不直接相信面板传回来的路径。
   */
  private applyFolder(root: unknown, pick: FolderPick): { text: string; failed?: true } {
    const t = panelText(this.uiLanguage);
    const report = inspectFolder(String(root ?? ''));
    if (!report.runtime.usable) {
      return { text: report.runtime.problem ?? report.problems[0] ?? t.folderUnusable, failed: true };
    }
    const patch: DeepPartial<GptSovitsConfigSection> = { runtimeDir: report.root, serverUrl: '' };
    const weights = pick.weights
      ? report.weights.find((w) => w.gpt === pick.weights?.gpt && w.sovits === pick.weights?.sovits)
      : undefined;
    const chosen = weights && !weights.problem ? { gpt: weights.gpt, sovits: weights.sovits } : null;
    if (chosen) patch.weights = chosen;
    const ref = pick.ref ? report.refs.find((r) => r.audio === pick.ref) : undefined;
    if (chosen && ref) {
      // 官方预设不吃全局自备权重；把「权重 + 这段参考音频」落成一个自定义音色并切过去，
      // 否则面板说「用上权重」，合成时却被官方音色挡掉。
      const voices = this.cfg.voices ?? [];
      const existing = voices.find((v) =>
        v.audio === ref.audio && v.weights.gpt === chosen.gpt && v.weights.sovits === chosen.sovits);
      const voice: CustomVoice = existing ?? {
        id: newCustomVoiceId(),
        name: basename(report.root) || UNNAMED_VOICE,
        audio: ref.audio,
        text: ref.text,
        weights: chosen,
      };
      if (!existing) patch.voices = [...voices, voice];
      patch.voice = { preset: voice.id, name: voice.name, audio: voice.audio, text: voice.text };
    } else if (ref) {
      patch.voice = { audio: ref.audio, text: ref.text };
    }
    this.opts.persist(patch);
    if (chosen) {
      // 与「换音色」同一条路：先按 SoVITS 版本头对齐推理模型，再就地换权重。
      this.alignModel(chosen);
      this.syncWeightsAfterVoiceChange();
    }
    if (chosen && !ref) return { text: t.folderWeightsNeedRef };
    return { text: t.folderApplied(report.root, !!chosen && !!ref, !!ref) };
  }

  /** 连用户已经跑起来的 api_v2：先试连，通了才写进配置。 */
  private async useService(url: string): Promise<{ text: string; failed?: true }> {
    const t = panelText(this.uiLanguage);
    const result = await probeService(url);
    if (!result.ok) return { text: result.detail, failed: true };
    this.opts.persist({ serverUrl: url.trim(), runtimeDir: '' });
    return { text: t.serviceConnected(result.detail) };
  }

  /** 回到「下载托管运行时」这条默认路。 */
  private useManagedRuntime(): { text: string } {
    this.opts.persist({ serverUrl: '', runtimeDir: '' });
    return { text: panelText(this.uiLanguage).managedChosen };
  }

  /** 云端合成一句；密钥只在这次调用里解密，失败消息已脱敏。 */
  private async synthCloudLine(text: string, signal?: AbortSignal, lang: SpeechLang = this.cfg.textLang, instruction?: string): Promise<{ sampleRate: number; pcm: Buffer; wav: Buffer }> {
    const key = this.cloudKeys.read();
    if (!key) throw new Error('云端密钥还没设置：到「音色」页的云端分组里填一次');
    const audio = await synthCloud(text, {
      baseUrl: this.cfg.cloudBaseUrl,
      model: this.cfg.cloudModel,
      voice: this.cloudVoiceId(),
      speed: this.cfg.speed,
      timeoutMs: this.cfg.cloudTimeoutMs || 60_000,
      key,
      language: lang === 'auto' ? '' : lang,
      instructions: (instruction ?? this.cfg.cloudInstructions ?? '').trim(),
      provider: this.cloudSpec().id,
      region: this.cfg.cloudRegion,
      groupId: this.cfg.cloudGroupId,
      appId: this.cfg.cloudAppId,
      cluster: this.cfg.cloudCluster,
    }, signal);
    return { sampleRate: audio.sampleRate, pcm: audio.pcm, wav: audio.wav };
  }

  /** 配置里的自备权重，校验过版本与文件；用不上时 `problem` 里是原因。
   *  选中音色自带权重时用音色的；官方音色不吃全局权重（用自己的官模 LoRA 或底模）；
   *  其余音色没有自带权重时才回落到全局配置。 */
  private trained(): TrainedResult {
    const custom = selectedCustomVoice(this.cfg.voices ?? [], this.cfg.voice.preset);
    const officialPreset = !custom && isPreset(this.cfg.voice.preset);
    const own = resolveTrained(effectiveWeights(custom, this.cfg.weights, officialPreset), this.version());
    if (own.weights || own.problem) return own;
    const off = this.official();
    return off ? { weights: off, problem: null, official: true } : own;
  }

  /** 官模只在「显卡档 + 托管安装 + 选中带官模的预设」时生效；权重没装完就先用底模。 */
  private official(): TrainedWeights | null {
    if (this.version() !== 'v5turbo') return null;
    if (this.backend().kind !== 'managed') return null;
    return officialWeights(this.weights.dir(), this.cfg.voice.preset);
  }

  /** 权重签名：变了说明配置里换了模型。底模也进签名，切换「自备 ↔ 底模」才不会被当成没变。 */
  private weightsSignature(): string {
    const t = this.trained().weights;
    return `${this.version()}|${t ? `${t.gpt}|${t.sovits}` : 'base'}`;
  }

  /** 内置底模的绝对路径；连已有服务时无从得知它在哪，返回 null。 */
  private baseTarget(): TrainedWeights | null {
    const b = this.backend();
    if (b.kind === 'remote') return null;
    if (b.kind === 'managed') return installedBaseWeights(this.weights.dir(), this.version());
    // 自备目录按运行时根拼：那里的 pretrained_models 就是真实目录，不是联接。
    const w = weightPaths(this.version());
    return { gpt: join(b.dir, w.t2s), sovits: join(b.dir, w.vits) };
  }

  /** 配置希望服务加载的权重；连已有服务又没填自备权重时为 null(不知道底模路径，只能不动)。 */
  private wantedTarget(): TrainedWeights | null {
    return this.trained().weights ?? this.baseTarget();
  }

  /**
   * 让服务加载当前配置指向的权重。启动时这份路径已经写进 yaml,这里管的是「服务在跑时改了配置」:
   * 走 `/set_gpt_weights` 与 `/set_sovits_weights` 就地换，不重启进程，也不打断正在播的句子。
   * 换失败只警告，并尽量退回上一组权重;同一条配置不重复试。
   */
  private async applyWeights(url: string): Promise<void> {
    // gsv.cpp 只认 GGUF，没有 /set_sovits_weights；自训练权重在 v1 明确不支持。
    if (this.gsvActive()) return;
    // 已有服务在另一台机器上时，权重/参考音频路径在对面不存在；按约定只提示、不切。
    const backend = this.backend();
    if (backend.kind === 'remote' && !isLocalService(backend.url)) {
      this.log.warn('已有服务不在本机，跳过换权重（路径只在本机有效）', { url: backend.url });
      return;
    }
    const sig = this.weightsSignature();
    if (sig === this.appliedWeights || sig === this.weightsFailed) return;
    const target = this.wantedTarget();
    const previous = this.appliedTarget;
    if (!target) { this.appliedWeights = sig; return; }
    try {
      await switchWeights(url, target, AbortSignal.timeout(WEIGHT_SWITCH_TIMEOUT_MS));
      this.appliedWeights = sig;
      this.appliedTarget = target;
      this.log.info('推理服务已换用这组权重', { gpt: target.gpt, sovits: target.sovits });
    } catch (err) {
      this.weightsFailed = sig;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log.warn('换权重失败，继续用原来的权重', { err: this.lastError, target });
      if (previous) {
        try {
          await switchWeights(url, previous, AbortSignal.timeout(WEIGHT_SWITCH_TIMEOUT_MS));
        } catch (back) {
          this.log.warn('退回上一组权重也失败', { err: String(back) });
        }
      }
    }
  }

  /**
   * 换音色后立刻把权重切过去，不等下一句：服务在跑就直接走 `/set_*_weights`，
   * 上一次失败也清掉（换过音色就该重试，不能因为一次失败一直沿用旧权重）。
   */
  private syncWeightsAfterVoiceChange(): void {
    if (this.gsvActive()) {
      // gsv.cpp 的 --allow-path 只能在启动时给；换到未放行的参考目录时重启一次。
      const audio = this.voice()?.audio;
      if (audio && !this.gsvAllowedDirs.has(dirname(audio)) && this.url()) void this.restartServer();
      return;
    }
    this.weightsFailed = '';
    const url = this.url();
    if (!url || this.server.state().phase !== 'ready') return;
    // 推理档刚被换音色自动对齐过：当前服务还是旧底座，下一句会走重启，先别切权重。
    if (this.appliedVersion !== null && this.appliedVersion !== this.version()) return;
    void this.applyWeights(url);
  }

  /** 一组权重需要哪个推理模型；没填或读不出返回 null。 */
  private weightsModel(weights: TrainedWeights | null | undefined): ModelVersion | null {
    if (!weights?.sovits) return null;
    return sovitsVersion(weights.sovits)?.version ?? null;
  }

  /** 换音色时把推理模型对齐到该权重需要的版本；返回想要的版本与实际生效的版本。 */
  private alignModel(weights: TrainedWeights | null | undefined): { want: ModelVersion; applied: ModelVersion | null } | null {
    const want = this.weightsModel(weights);
    if (!want || want === this.version()) return null;
    this.opts.persist({ voiceModel: want });
    const applied = this.version() === want ? want : null;
    if (!applied) this.log.warn('推理档受硬件限制，切不到权重需要的版本', { want, current: this.version() });
    return { want, applied };
  }

  /** 自动对齐 / 编辑保存后的回执：对齐成功报「已切换」，切不动或有版本差就报冲突。 */
  private alignNotice(align: { want: ModelVersion; applied: ModelVersion | null } | null, mismatch: ModelVersion | null): PanelNotice | undefined {
    if (align) {
      return align.applied
        ? { code: 'modelSwitched', model: align.applied }
        : { code: 'weightsMismatch', want: align.want, current: this.version() };
    }
    return mismatch && mismatch !== this.version() ? { code: 'weightsMismatch', want: mismatch, current: this.version() } : undefined;
  }

  /** 当前该用的权重与推理模型的版本冲突；启动兜底与面板提示共用这一份判断。 */
  private modelMismatch(): { want: ModelVersion; current: ModelVersion } | null {
    const custom = selectedCustomVoice(this.cfg.voices ?? [], this.cfg.voice.preset);
    const officialPreset = !custom && isPreset(this.cfg.voice.preset);
    const want = this.weightsModel(effectiveWeights(custom, this.cfg.weights, officialPreset));
    return want && want !== this.version() ? { want, current: this.version() } : null;
  }

  private backend(): Backend {
    if (this.cfg.serverUrl.trim()) return { kind: 'remote', url: this.cfg.serverUrl.trim().replace(/\/+$/, '') };
    if (this.cfg.runtimeDir.trim()) return { kind: 'own', dir: this.cfg.runtimeDir.trim() };
    return { kind: 'managed', dir: this.runtime.dir() };
  }

  /** 训练页管理器，懒建：面板第一次用时才构造。 */
  private trainer(): TrainerManager {
    if (!this.trainerManager) {
      this.trainerManager = new TrainerManager({
        runtimeDir: () => this.runtime.dir(),
        weightsDir: () => this.weights.dir(),
        dataDir: this.opts.dataDir,
        log: this.log,
        stopInference: async () => { this.hush(); await this.server.stop(); },
        modelVersion: () => this.version(),
      });
    }
    return this.trainerManager;
  }

  /** 训练页的门槛：只有托管安装且运行时就绪才放行，否则把原因直接抛给面板。 */
  private trainerGate(): TrainerManager {
    if (this.engine() === 'none') throw new Error('语音引擎已停用（在「语音」页选择了「不启用」），先选择本地或云端再训练。');
    if (this.gsvActive()) throw new Error('gsv.cpp 只做推理，不能训练；请切回「本地（PyTorch）」再训练。');
    if (this.softvoiceActive()) throw new Error('SoftVoice 只做推理，不能训练；请切回「本地（PyTorch）」再训练。');
    const b = this.backend();
    if (b.kind === 'remote') throw new Error('当前是「已有服务」模式：训练需要本机运行时。');
    if (b.kind === 'own') throw new Error('自备运行时目录不支持训练面板，请直接用该目录里的 webui.py。');
    if (this.runtime.status().phase !== 'ready') throw new Error('运行时还没装好，先到「语音」页安装。');
    return this.trainer();
  }

  /** 能接合成请求的地址;本机服务要预热完。 */
  private url(): string | null {
    if (this.softvoiceActive()) {
      const st = this.softvoice.state();
      return st.phase === 'ready' && this.warmed ? st.url : null;
    }
    if (this.gsvActive()) {
      const st = this.gsv.state();
      return st.phase === 'ready' && this.warmed ? st.url : null;
    }
    const b = this.backend();
    if (b.kind === 'remote') return b.url;
    const st = this.server.state();
    return st.phase === 'ready' && this.warmed ? st.url : null;
  }

  /** 上次见到的音色选择;变化时把该音色的参数镜像到配置字段（含权重），避免上个音色的值残留。 */
  private seenPreset = '';

  /**
   * 配置页就是自定义音色的管理界面：`voice.name/audio/text` 是「当前音色」的参数。
   * - 选中某个音色：把它的参数镜像到字段（含权重），用户随后改字段就等于改这个音色；
   * - 选「＋ 新建音色…」：名称、音频、台本都填齐就自动存成新音色并切过去（权重可选，成对）；
   * - 切回预设：清掉镜像过来的音频/台本（手填的路径不动），权重留作用户全局设置。
   * 在 `voice()` 与 `panelState()` 开头调用，配置页与面板两种入口都会收敛到一致状态。
   */
  private settlePreset(): void {
    const p = this.cfg.voice.preset;
    const v = this.cfg.voice;
    const voices = this.cfg.voices ?? [];
    const switched = p !== this.seenPreset;
    this.seenPreset = p;
    if (switched) this.scheduleEmotionWarm();
    const custom = selectedCustomVoice(voices, p);
    if (custom && switched) {
      // 刚切到这个音色：镜像它的全部参数，之后字段的改动即为对该音色的编辑。
      // 音色没自己的权重时不动全局权重——「音色管音色，权重是底座」，否则用户配好的自备权重会被清掉。
      const own = !!custom.weights.gpt && !!custom.weights.sovits;
      this.opts.persist({
        voice: { preset: custom.id, name: custom.name, audio: custom.audio, text: custom.text, emotion: '' },
        ...(own ? { weights: custom.weights } : {}),
      });
      return;
    }
    if (p === NEW_VOICE_PRESET) {
      if (switched) {
        // 刚选「＋ 新建音色…」：清空名称/音频/台本，进入空白新建态（权重保留，作为新音色的默认）。
        this.opts.persist({ voice: { preset: NEW_VOICE_PRESET, name: '', audio: '', text: '', emotion: '' } });
        return;
      }
      const audio = v.audio?.trim() ?? '';
      const text = v.text?.trim() ?? '';
      if (!audio || !text) return; // 还没填齐，等用户填
      const seconds = existsSync(audio) ? readSeconds(audio) : null;
      const gpt = this.cfg.weights.gpt.trim(), sovits = this.cfg.weights.sovits.trim();
      const problems = validateCustomVoice({ name: v.name ?? '', text, gpt, sovits, seconds });
      if (!existsSync(audio)) problems.unshift(`参考音频不存在：${audio}`);
      if (problems.length) { this.voiceIssue = problems.join(' '); return; }
      const weights = gpt && sovits ? { gpt, sovits } : emptyWeights();
      const voice: CustomVoice = {
        id: newCustomVoiceId(),
        name: (v.name ?? '').trim() || UNNAMED_VOICE,
        audio, text, weights,
      };
      this.log.info('从配置页新建了音色', { id: voice.id, name: voice.name, withWeights: !!weights.gpt });
      this.opts.persist({ voices: [...voices, voice], voice: { preset: voice.id, name: voice.name, audio: voice.audio, text: voice.text } });
      this.seenPreset = voice.id;
      return;
    }
    if (!custom) {
      if (!isPreset(p)) return;
      // 预设音色：把包内的参考音频与台本镜像进字段，用户看得见当前用的是什么文件（按语音语言选）。
      const f = presetFiles(p, this.cfg.textLang);
      if (!existsSync(f.audio) || !existsSync(f.text)) return;
      const text = readText(f.text);
      const mirrored = !v.audio || PRESET_PATH.test(v.audio) || voices.some((x) => x.audio === v.audio);
      if ((switched || mirrored) && (v.audio !== f.audio || v.text !== text)) {
        this.opts.persist({ voice: { preset: p, name: '', audio: f.audio, text, emotion: '' } });
      }
      return;
    }
    // 选着自定义音色且字段被改过：写回该音色（名称只在「音色」面板里改，这里忽略 voice.name）。
    const gpt = this.cfg.weights.gpt.trim(), sovits = this.cfg.weights.sovits.trim();
    const weights = gpt && sovits ? { gpt, sovits } : emptyWeights();
    const name = custom.name;
    const audio = v.audio?.trim() ?? custom.audio;
    const text = v.text?.trim() ?? custom.text;
    const changed = name !== custom.name || audio !== custom.audio || text !== custom.text
      || weights.gpt !== custom.weights.gpt || weights.sovits !== custom.weights.sovits;
    if (!changed) return;
    if (audio !== custom.audio) {
      const seconds = existsSync(audio) ? readSeconds(audio) : null;
      const problems = validateCustomVoice({ name, text, gpt, sovits, seconds });
      if (!existsSync(audio)) problems.unshift(`参考音频不存在：${audio}`);
      if (problems.length) { this.voiceIssue = problems.join(' '); return; }
    }
    const updated: CustomVoice = { id: custom.id, name, audio, text, weights };
    this.log.info('配置页更新了音色', { id: custom.id, name });
    this.opts.persist({
      voices: voices.map((x) => (x.id === custom.id ? updated : x)),
      voice: { preset: custom.id, name: updated.name, audio: updated.audio, text: updated.text },
    });
  }

  /**
   * 当前音色的基础参考（不含情绪）：自定义参考音频优先，其次是选中的音色（自定义音色或预设）。
   * 音频先量时长：超出 3–10 秒时 api_v2 只回 400、不说原因，这里替它说明。
   */
  private baseVoice(): VoiceRef | null {
    const v = this.cfg.voice;
    const custom = selectedCustomVoice(this.cfg.voices ?? [], v.preset);
    if (custom) {
      if (!custom.audio) {
        this.voiceIssue = '这个音色还没有参考音频：在配置里选一段 3–10 秒的 WAV。';
        return null;
      }
      if (!existsSync(custom.audio)) {
        this.voiceIssue = `这个音色的参考音频不见了：${custom.audio}`;
        return null;
      }
      this.voiceIssue = referenceIssue(custom.audio);
      return this.voiceIssue ? null : { audio: custom.audio, text: custom.text, preset: custom.id, emotion: null };
    }
    if (v.preset === NEW_VOICE_PRESET) {
      this.voiceIssue = '新建音色还差参数：在配置里选参考音频、填台本（名称可留空），填齐就自动保存。';
      return null;
    }
    if (v.audio && existsSync(v.audio) && !PRESET_PATH.test(v.audio)) {
      // 手填的参考音频（不属于任何音色、也不是预设镜像）也照旧生效，兼容老配置。
      this.voiceIssue = referenceIssue(v.audio);
      return this.voiceIssue ? null : { audio: v.audio, text: v.text, preset: null, emotion: null };
    }
    const id = isPreset(v.preset) ? v.preset : DEFAULT_PRESET;
    const f = presetFiles(id, this.cfg.textLang);
    return existsSync(f.audio) && existsSync(f.text)
      ? { audio: f.audio, text: readText(f.text), preset: id, emotion: null }
      : null;
  }

  /**
   * 当前生效的参考：基础参考 + 手动选中的情绪（关掉「模型自主判断情绪」时才生效）。
   * 情绪文件缺失/时长不合规时回退基础参考，不让整句失声。
   */
  private voice(): VoiceRef | null {
    this.settlePreset();
    this.voiceIssue = null;
    const base = this.baseVoice();
    if (!base) return null;
    const manual = this.cfg.emotionAuto ? '' : (this.cfg.voice.emotion ?? '');
    if (!manual || !base.preset) return base;
    const emotion = this.emotionFor(base.preset, manual);
    return emotion ? { audio: emotion.audio, text: emotion.text, preset: base.preset, emotion: emotion.id } : base;
  }

  /** 模型（或试听）点名的情绪：只在自动开关打开、或 force 时生效；找不到回退基础参考。 */
  private voiceFor(emotion?: string, force = false): VoiceRef | null {
    const base = this.voice();
    const want = (emotion ?? '').trim();
    if (!want || (!this.cfg.emotionAuto && !force) || !base?.preset) return base;
    const found = this.emotionFor(base.preset, want);
    if (!found) {
      this.log.warn('情绪认不出，这一句用基础参考', { voice: base.preset, emotion: want });
      return base;
    }
    return { audio: found.audio, text: found.text, preset: base.preset, emotion: found.id };
  }

  /** 当前音色 id（预设 id 或自定义音色 id）；手填路径/新建态时为空。 */
  private currentVoiceId(): string {
    const p = this.cfg.voice.preset;
    if (isPreset(p)) return p;
    return selectedCustomVoice(this.cfg.voices ?? [], p)?.id ?? '';
  }

  /** 某个音色可用的情绪列表：GPT 预设读随包静态表，其余（GPT 自定义 / SoftVoice 音色）读 config.emotions。 */
  private emotionRefs(voiceId: string): EmotionView[] {
    if (!voiceId) return [];
    if (this.isSoftvoiceVoiceKey(voiceId)) {
      if (this.softvoiceReport()?.speechOnly) return [];
      return emotionsOf(this.cfg.emotions ?? [], voiceId).map((e) => ({
        id: e.id, name: e.name, audio: e.audio, text: e.text, editable: true,
      }));
    }
    if (isPreset(voiceId)) {
      return presetEmotions(voiceId).flatMap((e) => {
        const audio = presetAsset(e.file, 'wav');
        if (!existsSync(audio)) return [];
        const textFile = presetAsset(e.file, 'txt');
        return [{ id: e.id, name: e.name, audio, text: existsSync(textFile) ? readText(textFile) : '', editable: false }];
      });
    }
    return emotionsOf(this.cfg.emotions ?? [], voiceId).map((e) => ({
      id: e.id, name: e.name, audio: e.audio, text: e.text, editable: true,
    }));
  }

  /** 按 id 或名字找情绪；文件缺失/时长不合规时告警并返回 null（调用方回退基础参考）。 */
  private emotionFor(voiceId: string, idOrName: string): EmotionView | null {
    const want = idOrName.trim().toLowerCase();
    if (!want) return null;
    const found = this.emotionRefs(voiceId).find(
      (e) => e.id.toLowerCase() === want || e.name.trim().toLowerCase() === want,
    );
    if (!found) return null;
    if (!existsSync(found.audio)) {
      this.warnEmotion(`missing:${found.id}`, '情绪参考音频不见了，回退基础参考', { emotion: found.id, audio: found.audio });
      return null;
    }
    const issue = referenceIssue(found.audio);
    if (issue) {
      this.warnEmotion(`bad:${found.id}`, '情绪参考音频时长不合规，回退基础参考', { emotion: found.id, issue });
      return null;
    }
    return found;
  }

  /** 同一异常的告警只打一次，避免每句都刷屏。 */
  private warnEmotion(key: string, message: string, detail?: Record<string, unknown>): void {
    if (this.warnedEmotions.has(key)) return;
    this.warnedEmotions.add(key);
    this.log.warn(message, detail);
  }

  /** 当前选中的自定义音色（没选或已删时 null）。 */
  private activeCustomVoice(): CustomVoice | null {
    return selectedCustomVoice(this.cfg.voices ?? [], this.cfg.voice.preset);
  }

  envPromptVars(): Record<string, string> {
    const w = stateWords(this.cfg.promptLanguage);
    const lang = languageWords(this.cfg.promptLanguage, this.cfg.textLang, this.autoTranslate());
    const names = this.emotionAutoNames();
    const emotionRule = names.length
      ? (this.cfg.promptLanguage === 'zh'
        ? `这个音色配了情绪参考（${names.join('、')}），现在由你按句判断。只有台词本身明显在演某种情绪（大笑、哭腔、发火、撒娇的低语）时，才在 \`sovits_speak\` 里传 \`emotion\`；拿不准、或只是普通叙述，就不要传，默认参考更稳。情绪只影响这一句，别为了「有变化」每句都换。之后开关或可用情绪变化会收到 \`[gpt-sovits.emotions]\` 事件，以最新事件为准。`
        : `This voice has emotion references (${names.join(', ')}), and you choose per line. Pass \`emotion\` to \`sovits_speak\` only when the line is clearly acting out a feeling (laughing, crying, angry, a soft coaxing whisper); when unsure or just narrating, omit it — the default reference is steadier. An emotion affects that line only, so do not switch every line just for variety. Later changes to this switch or the available emotions arrive as \`[gpt-sovits.emotions]\` events; follow the latest one.`)
      : '';
    const base: Record<string, string> = {
      'sovits.state': this.stateFor(w),
      'sovits.language': `${lang.name}——${lang.rule}`,
      'sovits.languageStatus': languageStatusLine({
        promptLang: this.cfg.promptLanguage === 'en' ? 'en' : 'zh', engine: this.engine(), softvoice: this.softvoiceActive(),
        cloudProvider: this.cloudSpec().id, textLang: this.cfg.textLang, autoTranslate: this.autoTranslate(), translateModel: this.cfg.translateModel,
      }),
      'sovits.share': shareWords(this.cfg.promptLanguage, this.cfg.shareAudio),
      'sovits.emotions': emotionRule,
      'sovits.channel': channelWords(this.cfg.promptLanguage, this.cfg.channelVoice),
      'sovits.qqbot': qqbotWords(this.cfg.promptLanguage, this.cfg.qqbotVoice),
    };
    // 模板文件按提示词语言选：在固定外层模板里代入整段正文，Link 声明因此不依赖运行配置。
    let prompt = '';
    try {
      prompt = renderEnvPrompt(readFileSync(ENV_PROMPT_FILES[this.cfg.promptLanguage === 'en' ? 'en' : 'zh'], 'utf8'), base).trim();
    } catch (err) {
      this.log.warn('读取环境提示词模板失败', { err: err instanceof Error ? err.message : String(err) });
    }
    return { ...base, 'sovits.prompt': prompt };
  }

  /** 自动判断打开时，当前音色（GPT 或 SoftVoice）可用的情绪名（给提示词与工具 enum 用）。 */
  private emotionAutoNames(): string[] {
    if (!this.cfg.emotionAuto) return [];
    const voiceId = this.softvoiceActive() ? this.softvoiceCurrentVoiceKey() : this.currentVoiceId();
    if (!voiceId) return [];
    return this.emotionRefs(voiceId)
      .filter((e) => existsSync(e.audio) && !referenceIssue(e.audio))
      .slice(0, MAX_EMOTIONS_PER_VOICE)
      .map((e) => e.name);
  }

  private stateFor(w: ReturnType<typeof stateWords>): string {
    // 显式「不启用」：提示词里的 sovits.state 与 HTTP /health 的 state 都走这里，
    // 不能落到下面被说成「已停止」或「未安装」。
    if (this.engine() === 'none') return w.disabled;
    // 云端不依赖本地推理服务与参考音频：只看 cloudReady()，否则会把可用的云端误判成「未安装」，
    // envPromptVars 的 sovits.state 和 HTTP API 的 stateText 也会跟着错。
    if (this.engine() === 'cloud') return this.cloudReady() ? w.available : w.error(this.cloudIssue());
    if (this.softvoiceActive()) {
      const platformIssue = softvoicePlatformProblem();
      if (platformIssue) return w.error(platformIssue);
      if (this.softvoiceSwitching) return w.starting;
      const root = this.softvoiceRuntimeDir();
      if (!root) return w.notInstalled;
      const report = this.softvoiceReport();
      if (!report || !report.ok) return w.error(report?.problem ?? 'SoftVoice 完整运行时不可用');
      if (report.speechOnly && this.softvoiceVoiceKey()) return w.error('便携运行时只支持内置音色；请改用完整运行时，或切回内置音色');
      const packIssue = this.softvoicePackIssue();
      if (packIssue) return w.error(packIssue);
      if (this.url()) return w.available;
      if (this.sleeping) return this.sleepReason === 'low-memory' ? w.asleepLowMemory : w.asleep;
      const st = this.softvoice.state();
      if (st.phase === 'error') return w.error(st.detail ?? '');
      if (this.softvoiceLastSwitchError && !this.url()) return w.error(this.softvoiceLastSwitchError);
      if (st.phase === 'starting' || (st.phase === 'ready' && !this.warmed) || this.warming || this.launching) return w.starting;
      return this.localResourcesReady() ? w.stopped : w.notInstalled;
    }
    if (!this.voice()) return this.voiceIssue ?? w.noVoice;
    if (this.url()) return w.available;
    if (this.sleeping) return this.sleepReason === 'low-memory' ? w.asleepLowMemory : w.asleep;
    const st = this.gsvActive() ? this.gsv.state() : this.server.state();
    if (st.phase === 'error') return w.error(st.detail ?? '');
    if (st.phase === 'starting' || this.warming || this.launching) return w.starting;
    // 资源装好、只是服务停着：说「已停止」，别让模型以为要重新安装。
    if (this.localResourcesReady()) return w.stopped;
    return w.notInstalled;
  }

  tools(): ToolDef[] {
    const [speak, hush] = SOVITS_TOOL_DECLS;
    const emotionNames = this.emotionAutoNames();
    const properties = { ...(speak!.parameters as { properties?: Record<string, unknown> }).properties };
    // 始终保留 emotion 参数位：宿主只在启动/重载前缀时装配工具表，配置热改不会刷新 schema；
    // 可用情绪名称由 `gpt-sovits.emotions` 事件告知模型。
    if (emotionNames.length) {
      properties.emotion = {
        type: 'string',
        enum: emotionNames,
        description: 'Optional emotion for this line, chosen from the list; omit it when unsure or for plain narration. It only affects this line.',
      };
    }
    return [
      {
        ...speak!,
        description: speakToolDescription({
          textLang: this.cfg.textLang,
          autoTranslate: this.autoTranslate(),
          softvoice: this.softvoiceActive(),
          shareAudio: this.cfg.shareAudio,
          channelVoice: this.cfg.channelVoice,
          emotionNames,
          breezeCloud: this.engine() === 'cloud' && this.cloudSpec().id === 'breeze',
          languageStatus: languageStatusLine({
            promptLang: 'en', engine: this.engine(), softvoice: this.softvoiceActive(), cloudProvider: this.cloudSpec().id,
            textLang: this.cfg.textLang, autoTranslate: this.autoTranslate(), translateModel: this.cfg.translateModel,
          }),
        }),
        parameters: { ...speak!.parameters, properties },
        handler: async (args) => {
          const rawLang = args.lang;
          const lineLang = parseSpeechLang(rawLang);
          const outcome = await this.speak(
            String(args.text ?? ''),
            args.silent === true,
            true,
            typeof args.emotion === 'string' ? args.emotion : undefined,
            false,
            undefined,
            lineLang,
            typeof args.instruction === 'string' ? args.instruction : undefined,
          );
          if (rawLang === undefined || rawLang === null || String(rawLang).trim() === '' || lineLang) return outcome;
          return {
            ...outcome,
            text: `${outcome.text} (lang "${String(rawLang)}" is invalid; expected zh, ja, en, yue, ko, de, fr, es, it, ru, pt or auto, so the configured speech language was used.)`,
          };
        },
      },
      { ...hush!, handler: async () => { this.hush(); return 'Stopped.'; } },
    ];
  }

  /** 排进队列：本机纯外放入队即返回；silent / shareAudio 等整句 PCM 后再回执。 */
  private async speak(
    script: string,
    silent = false,
    syncBubble = true,
    emotion?: string,
    forceEmotion = false,
    refOverride?: { audio: string; text: string },
    langOverride?: SpeechLang,
    instructionOverride?: string,
  ): Promise<ToolOutcome> {
    const lineLang = langOverride ?? this.cfg.textLang;
    const lineInstruction = (instructionOverride ?? '').trim();
    this.syncLanguage();
    // 引擎设为「不启用」：不拉起本地服务、不发云端请求，直接按不可用处理。
    if (this.engine() === 'none') {
      return { text: `Voice unavailable: ${this.stateFor(stateWords('en'))}.`, failed: true };
    }
    // 以 `【唱】` 开头：这句不当台词念，交给唱歌插件唱出来并直接写进本机播放器（桌宠/对话页）。
    // 唱不出来（插件没装、引擎没就绪）就退回去念歌词，不影响正常出声。
    // `silent: true` 只合成不本机外放（给 QQ 等渠道用），但仍把 WAV 作为附件交出去——
    // 那些渠道只认 `[blob …]` / `log:` 句柄，读不到本机路径。
    const song = SING_MARK.exec(script);
    if (song) {
      const lyrics = script.slice(song[0].length).trim();
      if (lyrics) {
        try {
          const wav = await this.singViaSinger(lyrics, AbortSignal.timeout(SING_PLAY_TIMEOUT_MS));
          const head = parseWavHeader(wav);
          if (!head) throw new Error('sing returned no WAV header');
          const pcm = wav.subarray(head.dataStart);
          if (!pcm.length) throw new Error('sing returned empty audio');
          const seconds = pcm.length / 2 / head.sampleRate;
          const played = !silent && this.cfg.playLocally;
          if (played) {
            await this.player.write(head.sampleRate, pcm, 1);
            this.player.flush();
          }
          if (this.cfg.saveAudio) this.saveLine(pcm, head.sampleRate);
          this.log.info('唱了一句', { chars: [...lyrics].length, seconds: Number(seconds.toFixed(2)), played });
          const outcome: ToolOutcome = { text: `Sang one line (${seconds.toFixed(1)} s)${played ? ' on this computer' : ''}.` };
          if (this.cfg.shareAudio || silent) {
            outcome.blobs = [{
              bytes: wav,
              mime: 'audio/wav',
              name: 'song.wav',
              fallbackText: 'This song as an audio file; hand this handle to another plugin (the QQ voice parameter, for example) to send it.',
            }];
          }
          return outcome;
        } catch (err) {
          this.log.warn('点歌没唱成，这句改用普通语音念', { err: err instanceof Error ? err.message : String(err), lyrics });
          script = lyrics;
        }
      }
    }
    const text = ttsSafe(speechText(script));
    if (!text) {
      // 只剩标记/符号时念不出东西；记下原文开头，下次能看出是哪类残渣。
      if (script.trim()) this.log.warn('台词只有标记，没有可念的文字', { head: [...script].slice(0, 80).join('') });
      return { text: 'Nothing to say: the text has only markup.' };
    }
    const cloud = this.engine() === 'cloud';
    if (!this.softvoiceActive()) {
      try {
        this.assertEngineLanguage(text, lineLang);
      } catch (err) {
        return { text: `Voice unavailable: ${err instanceof Error ? err.message : String(err)}`, failed: true };
      }
    }
    if (cloud) {
      if (!this.cloudReady()) {
        return { text: `Voice unavailable: cloud mode is on but ${this.cloudIssue()}.`, failed: true };
      }
    } else if (this.softvoiceActive()) {
      const issue = this.softvoiceIssue();
      if (issue) return { text: `Voice unavailable: ${issue}.`, failed: true };
      try {
        this.validateSoftvoiceLanguages(text, lineLang);
      } catch (err) {
        return { text: `Voice unavailable: ${err instanceof Error ? err.message : String(err)}`, failed: true };
      }
    } else if (!this.voice() && !refOverride) {
      return { text: `Voice unavailable: ${this.voiceIssue ?? 'no reference audio is set'}.`, failed: true };
    }
    // 本机服务没起（随机启动关着 / 闲置回收 / 意外退出）：先拉起并等预热，再排这一句。
    if (!cloud && !this.url()) {
      const started = await this.ensureLocalReadyForTool();
      if (!started.ok) return { text: `Voice unavailable: ${started.reason}.`, failed: true };
    }
    const ready = cloud || !!this.url();
    if (!ready) return { text: `Voice unavailable: ${this.stateFor(stateWords('en'))}.`, failed: true };
    // 翻译放在排队之前：回执要写清真正念出去的是哪句；放进 pump 里做的话，模型永远看不到译文。
    const plan = await this.prepareSpeechText(text, lineLang);
    const spoken = plan.text;
    this.lastSpoken = { text: spoken, translated: plan.translated, at: nowIso(this.opts.timezone) };
    const ahead = this.queue.length + (this.current ? 1 : 0);
    // 开启「交给其他插件」或这一句本来就不外放（silent）时收下整句 PCM：
    // 后者让旧 QQ 插件（qq_draft 的 voice 只认 log:/mem: 句柄）拿到可发送的附件。
    const sharing = this.cfg.shareAudio || silent;
    let finish: ((wav: Buffer | null) => void) | undefined;
    const finished = sharing ? new Promise<Buffer | null>((resolve) => { finish = resolve; }) : null;
    // 记下当前事件游标：开播前只检查这之后是否已有 pet_say 气泡，不再等它出现。
    const bubbleFrom = syncBubble && !silent && this.cfg.playLocally && this.gsvActive() && this.bubbleInUse()
      ? (this.host?.store.latestCursor() ?? 0) + 1
      : 0;
    // 情绪随这一句入队：等真正播出时再按当时音色解析；自动开关关着时模型参数不生效。
    const wanted = (emotion ?? '').trim();
    const emotionToken = forceEmotion || this.cfg.emotionAuto ? wanted || undefined : undefined;
    let ref = refOverride;
    if (ref) {
      if (!existsSync(ref.audio)) {
        this.log.warn('试听指定的参考音频不见了，改用当前音色', { audio: ref.audio });
        ref = undefined;
      } else {
        const issue = referenceIssue(ref.audio);
        if (issue) {
          this.log.warn('试听指定的参考音频时长不合规，改用当前音色', { audio: ref.audio, issue });
          ref = undefined;
        }
      }
    }
    const started = new Promise<void>((done) => {
      this.queue.push({
        text, spoken, at: Date.now(), silent, bubbleFrom, started: done,
        ...(emotionToken ? { emotion: emotionToken } : {}),
        ...(forceEmotion ? { forceEmotion: true } : {}),
        ...(ref ? { ref } : {}),
        lang: plan.lang,
        ...(lineInstruction ? { instruction: lineInstruction } : {}),
        ...(finish ? { finish } : {}),
      });
    });
    if (ready) void this.pump();
    // 提示词先 `sovits_speak`、紧跟 `pet_say`，宿主按顺序执行工具：等这句真正开始出声再回执，
    // 气泡才会在声音响起时出现（多句排队时等轮到这一句）。silent / 不外放没有声音要对齐；
    // silent / shareAudio 要交付整句 PCM，下面等 finished。
    if (!silent && this.cfg.playLocally) await started;
    const said = spokenReceipt(spoken, { ahead, lang: plan.lang, translated: plan.translated });
    if (!finished) return { text: said };
    const wav = await Promise.race([finished, delayed(SHARE_WAIT_MAX_MS)]);
    if (!wav) return { text: `${said} No audio attachment this time: the line did not finish within ${SHARE_WAIT_MAX_MS / 1000} s.` };
    return {
      text: said,
      // 字节由宿主存成 log: 附件，句柄随回执交给模型；别的插件（QQ 等）用同一个句柄取回这段音频。
      blobs: [{
        bytes: wav,
        mime: 'audio/wav',
        name: 'line.wav',
        fallbackText: 'This line as an audio file; hand this handle to another plugin (the QQ voice parameter, for example) to send the same audio.',
      }],
    };
  }

  private hush(): void {
    for (const item of this.queue.splice(0)) { item.started(); settleLine(item, null); }
    this.current?.abort();
    // 被打断的当前句也要立刻结束 `sovits_speak` 的等待（合成端可能还没来得及响应 abort）。
    this.currentStart?.();
    // 已排进播放器、还在等上一句播完的句子也一起放行，免得工具调用一直等。
    for (const cancel of [...this.pendingStarts]) cancel();
    this.player.cut();
  }

  /** 播放器里还排着多少毫秒音频（正在播的剩余部分 + 还没轮到的队列）。 */
  private playerQueuedMs(): number {
    const queued = typeof this.player.queuedMs === 'function' ? this.player.queuedMs() : 0;
    return Number.isFinite(queued) && queued > 0 ? queued : 0;
  }

  /**
   * 音频已经写进播放器后，等真正轮到这一句出声再调用 `onFirst`：
   * 播放器里还压着上一句时，延迟就是上一句剩下的时长，避免气泡先亮、声音后到。
   * 返回预计出声的时间戳；hush/停止时 `pendingStarts` 会立刻放行等待。
   */
  private startWhenAudible(startsInMs: number, onFirst: () => void): number {
    const delay = Math.max(0, Math.round(startsInMs));
    const at = Date.now() + delay;
    if (delay <= 0) { onFirst(); return at; }
    let timer: NodeJS.Timeout | undefined;
    const cancel = (): void => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      this.pendingStarts.delete(cancel);
      onFirst();
    };
    timer = setTimeout(() => {
      timer = undefined;
      this.pendingStarts.delete(cancel);
      onFirst();
    }, delay);
    timer.unref();
    this.pendingStarts.add(cancel);
    return at;
  }

  /** 桌面宠有没有在用：它的 `pet_say` 会把气泡记成一条 `desktop-pet.self` 事件。 */
  private bubbleInUse(): boolean {
    const store = this.host?.store;
    if (!store) return false;
    try {
      return store.range({ limit: 200 }).some((e) => this.isBubble(e));
    } catch {
      return false;
    }
  }

  private isBubble(e: EventEnvelope): boolean {
    return (e.type === 'desktop-pet.self' || e.type === 'desktop-pet.say')
      && (e.meta as { kind?: unknown } | undefined)?.kind === 'say';
  }

  /**
   * 气泡已经在台上（模型把 `pet_say` 排在 `sovits_speak` 前面）时返回 true。
   * 不再轮询/等待未来的气泡：`pet_say` 与 `sovits_speak` 在宿主里串行执行，等不到同一轮的气泡。
   */
  private bubbleAlreadyShown(fromCursor: number): boolean {
    const store = this.host?.store;
    if (!store) return false;
    try {
      // 气泡比上一声还新（且不太老）：模型把顺序倒过来了，气泡已经在台上。
      const latest = store.range({ toCursor: fromCursor - 1, limit: 80 }).filter((e) => this.isBubble(e)).at(-1);
      const newest = latest ? Date.parse(latest.ts) : 0;
      if (newest > this.lastSoundAt && Date.now() - newest <= BUBBLE_FRESH_MS) return true;
      // 上一次尝试（连接断开 / 去标点重试）时气泡可能已经显示。
      return store.range({ fromCursor, limit: 200 }).some((e) => this.isBubble(e));
    } catch {
      // 事件库读不了就当作没有气泡，照常出声。
      return false;
    }
  }

  /**
   * 合成一句话并写进播放器；返回首包时间和整句 PCM（只有开启保存或需要交付时才收）。
   * `silent` 为 true 时只合成不写播放器：这一句是给别的渠道（QQ 等）的，本机不该出声。
   * `deliver` 为 true 时收下整句并在返回值里给出 WAV。
   * 失败时抛出，由调用方决定要不要降级重试。`onFirst` 在第一次真正写进声卡时调用一次。
   */
  private async playLine(
    url: string, voice: { audio: string; text: string }, spoken: string,
    signal: AbortSignal, onFirst: () => void, silent: boolean, deliver: boolean, text = spoken,
    bubbleFrom = 0, retried = false, textLang: SpeechLang = this.cfg.textLang, onQueued: () => void = () => {},
  ): Promise<{ first: number; wav: Buffer | null }> {
    const gain = this.backend().kind === 'remote' || this.gsvActive() || this.softvoiceActive() ? 1 : OUTPUT_GAIN[this.version()];
    // 落盘或这一句要交出去时收整句；都没有时不占内存。
    const archive = this.cfg.saveAudio || deliver ? { rate: 0, chunks: [] as Buffer[] } : null;
    let first = 0;
    let audioMs = 0;
    let firstChunkAt = 0;
    const began = Date.now();
    const system = this.player.usesSystemPlayer === true;
    // 预缓冲：gsv 固定攒一点；PyTorch 只在「实测生成慢于播放」时按比例攒。
    const leadMs = this.leadTargetMs(spoken, silent);
    let held: Array<{ rate: number; pcm: Buffer }> = [];
    let heldMs = 0;
    // 气泡已经在台上就直接放行；没有也不再等（pet_say 只能在本工具返回后执行，等不到同一轮的气泡）。
    if (!silent && bubbleFrom) this.bubbleAlreadyShown(bubbleFrom);
    let released = leadMs <= 0;
    let queued = false;
    let announced = false;
    let cancelFrameFallback: (() => void) | undefined;
    const noteQueued = (): void => { if (queued) return; queued = true; onQueued(); };
    const announceNow = (): void => {
      if (announced) return;
      announced = true;
      cancelFrameFallback?.();
      first = Date.now();
      onFirst();
    };
    const announce = (startsIn: number): void => {
      if (announced) return;
      announced = true;
      first = this.startWhenAudible(startsIn, onFirst);
    };
    /** RtAudio 真首帧回调路径：等设备消费到这一句第一帧再放行；挂一个安全超时防设备异常卡死。 */
    const waitFrame = (startsIn: number): void => {
      if (announced || cancelFrameFallback) return;
      // 先给一个估算值，防止 pump 在 playLine 返回时误判「没有出过声」立刻放行；真首帧到达后由 announceNow 覆盖。
      first = Date.now() + Math.max(0, startsIn);
      const delay = Math.max(1200, startsIn + 1500);
      const fire = (): void => {
        clearTimeout(timer);
        this.pendingStarts.delete(fire);
        cancelFrameFallback = undefined;
        announceNow();
      };
      const timer = setTimeout(fire, delay);
      timer.unref();
      cancelFrameFallback = () => {
        clearTimeout(timer);
        this.pendingStarts.delete(fire);
        cancelFrameFallback = undefined;
      };
      this.pendingStarts.add(fire);
    };
    const onFrame = (): void => { announceNow(); };
    /** 能拿到 RtAudio 逐帧回调就等真首帧；系统播放器 / 旧路径仍用队列时长估算。 */
    const scheduleAudible = (startsIn: number): void => {
      if (announced) return;
      if (this.player.hasFramePlayback === true) waitFrame(startsIn);
      else announce(startsIn);
    };
    const release = async (): Promise<void> => {
      if (released) return;
      if (signal.aborted) { held = []; released = true; return; }
      const parts = held;
      held = [];
      released = true;
      if (!parts.length) return;
      let startsIn = 0;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        const written = await this.player.write(part.rate, part.pcm, gain, !system && i === 0 && !announced ? onFrame : undefined);
        if (i === 0 && typeof written === 'number' && written > 0) startsIn = written;
      }
      noteQueued();
      if (!system) scheduleAudible(startsIn);
    };
    let softRetried = false;
    let softCacheHit = false;
    for await (const c of this.synthStream(url, this.request(spoken, voice, textLang), signal)) {
      if ((c as LineChunk).retried === true) softRetried = true;
      if ((c as LineChunk).cacheHit === true) softCacheHit = true;
      if (!firstChunkAt) firstChunkAt = Date.now();
      const ms = (c.pcm.length / 2 / c.sampleRate) * 1000;
      audioMs += ms;
      if (archive) { archive.rate = c.sampleRate; archive.chunks.push(applyGain(c.pcm, gain)); }
      if (silent) {
        if (!announced) { announced = true; first = Date.now(); noteQueued(); onFirst(); }
        continue;
      }
      if (released) {
        const written = await this.player.write(c.sampleRate, c.pcm, gain, !system && !announced ? onFrame : undefined);
        noteQueued();
        if (!system && !announced) scheduleAudible(typeof written === 'number' && written > 0 ? written : 0);
      } else {
        held.push({ rate: c.sampleRate, pcm: c.pcm });
        heldMs += ms;
        if (heldMs >= leadMs) await release();
      }
    }
    // 句子比门槛短时，别把最后几块压在手里白等：直接全部写出去。
    if (!silent && !released) await release();
    if (!silent) {
      const startsIn = this.player.flush() ?? 0;
      // 系统播放器要整句落盘、交给播放进程后才出声；等 flush 入队后再放行首声。
      if (system && queued && !announced) announce(startsIn);
    }
    // 计时只包住合成流本身（播放/交付都在之后），silent 与交付句也照收；
    // 冷启动首句、走过重试和被打断的句子由 recordRtfSample 统一排除。
    this.recordRtfSample({
      chars: spoken.length,
      audioMs,
      synthMs: Date.now() - began,
      firstMs: firstChunkAt ? firstChunkAt - began : 0,
      retried: retried || softRetried,
      cacheHit: softCacheHit,
      aborted: signal.aborted,
    });
    if (!archive?.chunks.length) return { first, wav: null };
    const bytes = Buffer.concat(archive.chunks);
    if (this.cfg.saveAudio) this.saveLine(bytes, archive.rate);
    // 交出去的一律是带 RIFF 头的完整 WAV：别的插件拿这段字节去转码，裸 PCM 会被 ffmpeg 判成
    // 「Invalid data found when processing input」（QQ 语音就是这么失败的）。
    return { first, wav: deliver ? wavBytes(bytes, archive.rate) : null };
  }

  /** 生效的预缓冲比例：用户手动调过就照用；CPU / 核显或实测持续偏慢时用默认值。 */
  private effectivePlaybackLeadRatio(): number {
    if (this.softvoiceActive()) return 0;
    const stats = this.rtfWindows.torch.summary();
    return effectivePlaybackLead({
      setting: this.cfg.playbackLead ?? 0,
      // 3.0 宿主优先用本插件持久化的标记；0.2.x 仍按 config.json 里有没有这个键判断。
      explicit: playbackLeadWasSet(this.cfg, this.opts.botDir, !this.hasCoreApi()),
      pyTorch: this.localBackend() === 'torch',
      cpuLike: this.tier() === 'cpu',
      measuredRtf: stats?.ready ? stats.rtf : null,
      measuredReady: !!stats?.ready,
    });
  }

  /**
   * 本句的预缓冲门槛（毫秒）：统一播放策略 `auto` 沿用各引擎默认，`continuous` 优先连续、
   * `early` 优先开口；系统播放器/静默/整句返回场景不适用。没有样本、生成快于播放时 auto 给 0。
   */
  private leadTargetMs(spoken: string, silent: boolean): number {
    if (silent || this.player.usesSystemPlayer) return 0;
    const mode = normalizePlaybackMode(this.cfg.playbackMode);
    if (mode === 'early') return 0;
    if (mode === 'continuous') {
      if (this.gsvActive()) {
        return Math.max(0, Math.min(GSV_LEAD_MAX_MS, Math.max(GSV_LEAD_DEFAULT_MS, this.cfg.gsvLeadMs ?? GSV_LEAD_DEFAULT_MS)));
      }
      if (this.softvoiceActive()) return 800;
      const s = this.rtfWindows.torch.summary();
      if (s && s.secondsPerChar > 0) {
        const ratio = (this.cfg.playbackLead ?? 0) > 0 ? this.cfg.playbackLead : PLAYBACK_LEAD_CPU_DEFAULT;
        return Math.min(LEAD_CAP_MS, Math.max(800, Math.round(ratio * s.secondsPerChar * spoken.length * 1000)));
      }
      return 1000;
    }
    // auto：SoftVoice 自带 gate（P2）与首包流式；不能用 gsv 的 800ms 提前量把它拖慢。
    if (this.softvoiceActive()) return 0;
    // gsv 的流按片段成块到达，和 RTF 无关：固定再攒一点，抹平段间空档。老配置没这个键时用默认值。
    const gsvLead = this.gsvActive()
      ? Math.max(0, Math.min(GSV_LEAD_MAX_MS, this.cfg.gsvLeadMs ?? GSV_LEAD_DEFAULT_MS))
      : 0;
    const s = this.rtfWindows[this.localBackend()].summary();
    if (!s) return gsvLead;
    return Math.max(gsvLead, playbackLeadMs({
      ratio: this.effectivePlaybackLeadRatio(),
      chars: spoken.length,
      secondsPerChar: s.secondsPerChar,
      rtf: s.rtf,
    }));
  }

  /**
   * 记一句本地合成的实测。冷启动首句（服务刚起 / 闲置停服后第一句）只用来「消掉冷启动」，
   * 不进窗口；silent / 交付句、走过重试的句子和被打断的句子也排除。
   */
  private recordRtfSample(sample: {
    chars: number; audioMs: number; synthMs: number; firstMs: number;
    retried: boolean; aborted: boolean; cacheHit?: boolean;
  }): void {
    const cold = this.statsColdStart;
    if (!sample.aborted) this.statsColdStart = false;
    if (!shouldRecordRtf({ ...sample, coldStart: cold })) return;
    this.rtfWindows[this.localBackend()].add(sample);
  }

  /** 状态卡用的实测摘要：样本不足 `RTF_MIN_LINES` 时 `rtf` / `firstMs` 为 null。 */
  private statsState(): PanelState['stats'] {
    const backend = this.localBackend();
    const s = this.rtfWindows[backend].summary();
    return {
      backend,
      samples: s?.samples ?? 0,
      needed: RTF_MIN_LINES,
      rtf: s?.ready ? s.rtf : null,
      firstMs: s?.ready ? s.firstMs : null,
      windowAudioMs: s?.audioMs ?? 0,
    };
  }

  /** gsv.cpp 是否可用：已有服务、一键包装好或填了目录都算。 */
  private gsvAvailable(): boolean {
    if ((this.cfg.gsvCppUrl ?? '').trim()) return true;
    if (this.gsvJob.status().phase === 'ready') return true;
    return this.gsvReport()?.ok === true;
  }

  /** gsv.cpp 目录/地址/设备是启动参数：服务在跑时改了就地重启，别让新配置只写盘不生效。 */
  private restartGsvIfRunning(): void {
    if (!this.gsvActive() || this.stopped || this.serviceHeld) return;
    if (this.gsv.state().phase !== 'ready') return;
    this.gsvReportCache = null;
    void this.restartServer();
  }

  /**
   * 引擎推荐：先按硬件给先验，攒够 `RTF_MIN_LINES` 句后按实测改一次并锁定。
   * 只是建议，绝不自动切引擎；手动选择永远优先。
   */
  private recommendationState(): PanelState['recommend'] {
    const stats = this.rtfWindows[this.localBackend()].summary();
    const gsvAvailable = this.gsvAvailable();
    const softvoiceAvailable = this.softvoiceAvailable();
    const context = `${this.engine()}|${this.localBackend()}|${softvoiceAvailable}|${this.softvoiceVoiceKey()}`;
    if (context !== this.recommendContext) {
      this.recommendContext = context;
      this.recommendation.reset();
    }
    const prior = priorRecommendation({
      discreteGpu: this.cuda === true || this.amd.kind === 'supported',
      gsvAvailable,
      softvoiceAvailable,
    });
    this.recommendation.seed(prior);
    if (stats?.ready) {
      const backend = this.localBackend();
      // SoftVoice 自身已有 gate，不需要「本地预缓冲」档；偏慢时直接降级到 gsv / 云端。
      const alt: RecommendChoice = backend === 'softvoice'
        ? (gsvAvailable ? 'gsv' : 'cloud')
        : softvoiceAvailable ? 'softvoice' : (backend === 'gsv-cpp' || !gsvAvailable ? 'cloud' : 'gsv');
      this.recommendation.observe(stats.rtf, alt);
    }
    return {
      choice: this.recommendation.choice ?? prior.choice,
      source: this.recommendation.isMeasured ? 'measured' : 'prior',
      prior: prior.prior,
      cloudHint: prior.cloudHint,
      samples: stats?.samples ?? 0,
      needed: RTF_MIN_LINES,
      rtf: stats?.ready ? stats.rtf : null,
      // 只有本地引擎会跑本地合成并收集实测；云端 / 不启用时不能说「正在收集」，
      // 否则界面会永远停在「正在收集实测 0/3…」。
      collecting: this.engine() === 'local' && !stats?.ready,
    };
  }

  /**
   * 云端的一句：整段 WAV 一次回来，没有首块流式。写进播放器、落盘、交付附件都与本地同语义。
   * 音量由云端请求里的 `speed` 之外不再二次调节（交付的 WAV 保持厂商原样）。
   */
  private async playCloudLine(
    spoken: string, signal: AbortSignal, onFirst: () => void, silent: boolean, deliver: boolean, text = spoken,
    lang: SpeechLang = this.cfg.textLang, onQueued: () => void = () => {}, instruction?: string,
  ): Promise<{ first: number; wav: Buffer | null }> {
    const audio = await this.synthCloudLine(spoken, signal, lang, instruction);
    const system = this.player.usesSystemPlayer === true;
    let first = 0;
    if (silent) {
      first = Date.now();
      onQueued();
      onFirst();
    } else if (system) {
      // 系统播放器要整句落盘后才会出声：flush 入队后再按前面剩余时长放行首声。
      await this.player.write(audio.sampleRate, audio.pcm, 1);
      const startsIn = this.player.flush() ?? 0;
      onQueued();
      first = this.startWhenAudible(startsIn, onFirst);
    } else {
      // 整段 WAV 就绪即可回执，不让整段 write 拖住气泡；但若播放器里还压着上一句，
      // 等轮到这一句出声时再放行。
      const queued = this.playerQueuedMs();
      onQueued();
      first = this.startWhenAudible(queued, onFirst);
      await this.player.write(audio.sampleRate, audio.pcm, 1);
      this.player.flush();
    }
    if (this.cfg.saveAudio) this.saveLine(audio.pcm, audio.sampleRate);
    return { first, wav: deliver ? audio.wav : null };
  }

  /** 把这一句的 PCM 另存为 WAV；保存失败只记日志，不影响播放。 */
  private saveLine(pcm: Buffer, sampleRate: number): void {
    try {
      const dir = this.cfg.saveDir.trim() || join(this.opts.dataDir, 'out');
      mkdirSync(dir, { recursive: true });
      const d = new Date();
      const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
      const file = join(dir, `line-${stamp}.wav`);
      writeFileSync(file, wavBytes(pcm, sampleRate));
      this.log.info('GPT-SoVITS 语音已保存', { file });
      this.sweepSaved(dir);
    } catch (err) {
      this.log.warn('GPT-SoVITS 语音保存失败', { err: String(err) });
    }
  }

  /** 按「保留时长」清掉过期的语音文件；只认本插件写出的 `line-*.wav`，目录里别的文件不动。 */
  private sweepSaved(dir: string): void {
    const hours = this.cfg.saveKeepHours;
    if (!(hours > 0)) return;
    const cutoff = Date.now() - hours * 3_600_000;
    try {
      let removed = 0;
      for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        let mtime = 0;
        try { mtime = statSync(file).mtimeMs; } catch { continue; }
        if (!staleSavedLine(name, mtime, cutoff)) continue;
        rmSync(file, { force: true });
        removed += 1;
      }
      if (removed) this.log.info('已清理过期的语音文件', { dir, removed, hours });
    } catch (err) {
      this.log.warn('清理语音文件失败', { err: String(err) });
    }
  }

  /** 逐句合成并写进播放器;一句合成完就开始下一句，播放器按顺序播。 */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.stopped) {
        const item = this.queue.shift()!;
        const { spoken, at, started } = item;
        // 本机不外放开关关着时整句静音；句子级 silent 参数也一样。
        const silent = item.silent || !this.cfg.playLocally;
        const engine = this.engine();
        const cloud = engine === 'cloud';
        // 队列里还排着的句子在引擎被切成「不启用」后直接按不可用清空，不启动本地服务。
        if (engine === 'none') {
          started();
          settleLine(item, null);
          for (const rest of this.queue.splice(0)) { rest.started(); settleLine(rest, null); }
          break;
        }
        // 换底模版本只能重启：api_v2 的 `version` 只在启动时读 yaml，热换权重换不了底座。云端/gsv/SoftVoice 不碰这些。
        if (!cloud && !this.softvoiceActive() && !this.gsvActive() && this.backend().kind !== 'remote' && this.appliedVersion !== null && this.appliedVersion !== this.version()) {
          this.log.info('模型版本变了，重启推理服务', { from: this.appliedVersion, to: this.version() });
          await this.server.stop();
          this.appliedWeights = '';
          this.weightsFailed = '';
          await this.startServer();
        }
        const url = this.url();
        const voice = cloud
          ? null
          : this.softvoiceActive()
            ? this.softvoiceVoiceFor(item.emotion, item.forceEmotion)
            : (item.ref ? { ...item.ref, preset: null, emotion: null } : this.voiceFor(item.emotion, item.forceEmotion));
        if (cloud ? !this.cloudReady() : (!url || !voice)) {
          started();
          settleLine(item, null);
          for (const rest of this.queue.splice(0)) { rest.started(); settleLine(rest, null); }
          break;
        }
        const abort = new AbortController();
        this.current = abort;
        this.currentStart = started;
        let heard = false;
        let firstAt = 0;
        let wav: Buffer | null = null;
        // heard 表示音频已经交给播放器（或已出声），用于防止半句失败后重发导致重复；
        // onFirst 在真正轮到这一句出声时才触发，用来放行 sovits_speak / 后面的 pet_say 气泡。
        const onQueued = (): void => { heard = true; };
        const onFirst = (): void => { if (!silent) this.lastSoundAt = Date.now(); started(); };
        try {
          const played = cloud
            ? await this.playCloudLine(spoken, abort.signal, onFirst, silent, !!item.finish, item.text, item.lang, onQueued, item.instruction)
            : await (async () => {
              if (!this.softvoiceActive()) await this.applyWeights(url!);
              return this.playLine(url!, voice!, spoken, abort.signal, onFirst, silent, !!item.finish, item.text, item.bubbleFrom, false, item.lang, onQueued);
            })();
          firstAt = played.first;
          wav = played.wav;
          this.log.info(cloud ? '云端一句合成完' : this.softvoiceActive() ? 'SoftVoice 一句合成完' : 'GPT-SoVITS 一句合成完', {
            ...speechFingerprint(spoken), silent, waitMs: played.first - at, totalMs: Date.now() - at,
            ...(cloud ? {} : {
              emotion: voice?.emotion ?? '',
              emotionSource: item.ref ? 'preview' : item.emotion ? 'model' : voice?.emotion ? 'manual' : 'base',
            }),
          });
          this.lastError = null;
        } catch (err) {
          if (abort.signal.aborted) {
            // 被 hush() 打断，不算失败。
          } else {
            const message = err instanceof Error ? err.message : String(err);
            let ok = false;
            let recovered = '';
            // 原句已经试过一次；连接重试、去颜文字、去标点各最多再一次，总共封顶 4 次。
            let attempts = 1;
            const retry = async (text: string, label: string): Promise<void> => {
              if (attempts >= MAX_TTS_ATTEMPTS) return;
              attempts += 1;
              try {
                // 走过重试的句子不进实测窗口：重试的墙钟包含失败那次的等待，会把 RTF 带偏。
                const again = await this.playLine(url!, voice!, text, abort.signal, onFirst, silent, !!item.finish, item.text, item.bubbleFrom, true, item.lang, onQueued);
                firstAt ||= again.first;
                wav = again.wav;
                ok = true;
                recovered = label;
              } catch {
                ok = false;
              }
            };
            const soft = this.softvoiceActive();
            // 连接被服务端断开（undici 的 `terminated` 之类）时重发一次通常就好，这不是文本问题，
            // 不该拿「去掉标点」去试（社区实测 0.6.1 在 ROCm 上就是这种错）。
            const connectionDrop = isConnectionDrop(message) || (soft && /SoftVoice 连接失败/.test(message));
            if (!cloud && !heard && connectionDrop) await retry(spoken, '连接断开后重试');
            // SoftVoice 是确定性 400/语言错误，不做去颜文字/去标点二次重试；只保留上面的连接断开重试。
            if (!cloud && !soft) {
              // 服务端遇到「某一段只剩符号」的文本会在音素前端崩(空音素段 -> torch.cat 报错)。
              // 已经出过声就不再重试(会把半句重复播一次)，没出声时先去掉颜文字，再去掉标点。
              const stripped = ttsNoKaomoji(spoken);
              if (!ok && !heard && stripped && stripped !== spoken) await retry(stripped, '去掉颜文字后');
              const plain = ttsPlain(spoken);
              if (!ok && !heard && plain && plain !== spoken && plain !== stripped) await retry(plain, '去掉标点后');
              // 清洗后为空时 plain 也为空，上面的重试条件不成立；补一条日志，免得只剩「合成失败」看不出原因。
              if (!ok && !heard && !plain) {
                this.log.warn('清洗后没有可念的文字，跳过去标点重试', {
                  head: [...item.text].slice(0, 80).join(''),
                  spoken,
                });
              }
            }
            if (ok) {
              this.lastError = null;
              this.log.info(`${soft ? 'SoftVoice' : 'GPT-SoVITS'} ${recovered}合成成功`, { chars: [...spoken].length });
            } else if (!abort.signal.aborted) {
              this.lastError = message;
              if (cloud) this.log.warn('云端合成失败', { err: this.lastError, base: this.cfg.cloudBaseUrl, model: this.cfg.cloudModel });
              else if (soft) this.log.warn('SoftVoice 合成失败', { err: this.lastError });
              else this.log.warn('GPT-SoVITS 合成失败', { err: this.lastError, tier: this.tier(), streaming: this.tier() === 'rocm' ? 0 : 3 });
            }
          }
        } finally {
          // 有音频排进播放器时，started 由首声回调在轮到这一句时放行（多句排队不会提前）；
          // 失败、被打断或没有产出音频时在这里立刻结束等待。
          if (!firstAt) started();
          // 交付这一句的音频：成功给 WAV，失败、被打断、没合成出来都给 null（重复调用只生效一次）。
          settleLine(item, wav);
          this.current = null;
          this.currentStart = null;
        }
      }
    } finally {
      this.pumping = false;
      this.armIdle();
    }
  }

  /** 队列空了就开始计时：闲置到 `idleMinutes` 分钟就停服务释放显存；0 为不停。 */
  private armIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const minutes = this.cfg.idleMinutes;
    if (!minutes || minutes <= 0 || this.sleeping || this.stopped) return;
    // gsv / SoftVoice 模式下 PyTorch 那份是停的，得看真正在跑的后端，否则闲置回收永远不会触发。
    const st = this.softvoiceActive() ? this.softvoice.state() : this.gsvActive() ? this.gsv.state() : this.server.state();
    if ((!this.softvoiceActive() && !this.gsvActive() && this.backend().kind === 'remote') || st.phase !== 'ready') return;
    if (this.queue.length || this.current || this.pumping) return;
    this.idleTimer = setTimeout(() => { void this.sleep(); }, minutes * 60_000);
    this.idleTimer.unref();
  }

  /** 停掉本机服务并把状态记为休眠（原因：闲置到点 / 可用内存低于阈值）；下一句 `sovits_speak` 会重新拉起。 */
  private async sleep(reason: 'idle' | 'low-memory' = 'idle', memory?: { availableMiB: number; thresholdMiB: number }): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.stopped || this.sleeping) return;
    if (this.queue.length || this.current || this.pumping) return this.armIdle();
    const low = reason === 'low-memory';
    const detail = low
      ? { availableMiB: memory?.availableMiB, thresholdMiB: memory?.thresholdMiB }
      : { minutes: this.cfg.idleMinutes };
    if (this.softvoiceActive()) {
      if (this.softvoice.state().phase !== 'ready') return;
      this.sleeping = true;
      this.sleepReason = reason;
      this.warmed = false;
      this.log.info(low ? '系统可用内存低于阈值，停掉 SoftVoice 服务以释放资源' : 'SoftVoice 服务闲置，停掉以释放显存', detail);
      await this.softvoice.stop();
      this.refreshPrefix();
      return;
    }
    if (this.gsvActive()) {
      if (this.gsv.state().phase !== 'ready') return;
      this.sleeping = true;
      this.sleepReason = reason;
      this.warmed = false;
      this.log.info(low ? '系统可用内存低于阈值，停掉 gsv.cpp 服务以释放资源' : 'gsv.cpp 服务闲置，停掉以释放显存', detail);
      await this.gsv.stop();
      this.refreshPrefix();
      return;
    }
    if (this.backend().kind === 'remote' || this.server.state().phase !== 'ready') return;
    this.sleeping = true;
    this.sleepReason = reason;
    this.warmed = false;
    this.log.info(low ? '系统可用内存低于阈值，停掉推理服务以释放资源' : '推理服务闲置，停掉以释放显存', detail);
    await this.server.stop();
    this.refreshPrefix();
  }

  /**
   * 检查系统可用内存：低于 `lowMemorySleepMiB` 且没有在播/排队的句子、本地服务已就绪时停服休眠。
   * `availableBytes` 可显式传入（单测用）；不传则读系统可用内存。返回是否触发了休眠。
   */
  private async maybeSleepForLowMemory(availableBytes?: number): Promise<boolean> {
    const thresholdMiB = Math.max(0, Number(this.cfg.lowMemorySleepMiB) || 0);
    if (thresholdMiB <= 0) return false;
    if (this.stopped || this.sleeping || this.maintaining || this.engine() !== 'local') return false;
    if (this.queue.length || this.current || this.pumping) return false;
    const ready = this.softvoiceActive()
      ? this.softvoice.state().phase === 'ready'
      : this.gsvActive()
        ? this.gsv.state().phase === 'ready'
        : this.backend().kind !== 'remote' && this.server.state().phase === 'ready';
    if (!ready) return false;
    const available = typeof availableBytes === 'number' && Number.isFinite(availableBytes) ? availableBytes : freemem();
    if (!Number.isFinite(available)) return false;
    const thresholdBytes = thresholdMiB * 1024 * 1024;
    if (available >= thresholdBytes) return false;
    await this.sleep('low-memory', {
      availableMiB: Math.round(available / (1024 * 1024)),
      thresholdMiB,
    });
    return this.sleeping && this.sleepReason === 'low-memory';
  }

  /** 合成一句要用的请求参数；预热时可指定语言。SoftVoice 只产出 text 与解析后的 textLang。 */
  private request(text: string, voice: { audio: string; text: string; emotion?: string | null }, textLang: SpeechLang = this.cfg.textLang): LineRequest {
    if (this.softvoiceActive()) {
      return {
        text, textLang: synthLangFor(text, textLang), softvoice: true,
        ...(voice.emotion ? { emotion: voice.emotion } : {}),
      };
    }
    const rocm = !this.gsvActive() && this.tier() === 'rocm';
    return {
      text, refAudio: voice.audio, refText: voice.text, speed: this.cfg.speed, seed: this.cfg.seed,
      // `auto` 只在明确混排时交给 api_v2 逐段识别；其余按这一行自己定语言，避免「主人，」「五十块」被猜成日语。
      textLang: synthLangFor(text, textLang), promptLang: promptLanguageOf(voice.text),
      // ROCm 上「多段 + 流式」会在第二段起被服务端断开（社区 0.6.1 实测 `terminated`，同一句试听却正常）。
      // 这一档改成整句一次算、非流式返回：短句本来就能过，长句也不再分段，代价是首音晚一点。
      ...(rocm ? { splitMethod: 'cut0' } : {}),
      // 用户关掉流式输出时同样整句返回；默认（关掉这个开关）仍是 3，首块就播。
      ...(rocm || this.cfg.streamingOff === true ? { streamingMode: streamingModeFor(this.cfg.streamingOff, rocm) } : {}),
    };
  }

  /**
   * 按当前本地后端挑流式客户端：
   * PyTorch 走 api_v2 的 `streaming_mode`，gsv.cpp 走它自己的 `stream: true`，
   * SoftVoice 走 worker 的裸 PCM HTTP 流。
   */
  private synthStream(url: string, req: LineRequest, signal?: AbortSignal): AsyncGenerator<LineChunk> {
    if (this.softvoiceActive()) {
      const r = req as SoftvoiceLineRequest;
      return this.softvoice.synthesize(r.text, r.textLang, signal, r.emotion);
    }
    const r = req as SynthRequest;
    return this.gsvActive()
      ? gsvSynthesize(url, r, { sampleSteps: GSV_SAMPLE_STEPS, cfgRate: GSV_CFG_RATE }, signal)
      : synthesize(url, r, signal);
  }

  /** 配了翻译模型：英文/日文/韩文由插件翻译，提示词让模型照抄气泡原文，少一轮、气泡和声音更齐。 */
  private autoTranslate(): boolean {
    return !!(this.cfg.translateEndpoint ?? '').trim() && !!(this.cfg.translateModel ?? '').trim();
  }

  /**
   * 翻译前判断原文语言/脚本（仅用于选择翻译与回退语言，不影响参考台本的 promptLang）：
   * 假名→ja、谚文→ko、粤语特征→yue、汉字→zh、西里尔字母→ru、其余拉丁→en。
   * 拉丁语系共用拉丁脚本，无法仅凭字符区分 en/de/fr/es/it/pt，统一归为 en。
   */
  private translationSourceOf(text: string): SpeechLang {
    const value = String(text ?? '');
    const cjk = /[\u3041-\u3096\u3099\u309a\u30a1-\u30fa\u30fc\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/;
    if (/[\u0400-\u04ff]/.test(value) && !cjk.test(value)) return 'ru';
    return promptLanguageOf(value);
  }

  /** 翻译未配置或失败时，按原文语言回退送给引擎（不支持的源语言用 auto）。 */
  private fallbackSpeechLang(source: SpeechLang, requested: SpeechLang): SpeechLang {
    if (this.softvoiceActive()) {
      return source === 'auto' || (SOFTVOICE_LANGS as readonly string[]).includes(source) ? source : 'auto';
    }
    if (this.engine() === 'cloud') {
      return source === 'zh' || source === 'en' || source === 'ja' || source === 'ko' ? source : requested;
    }
    return source === 'zh' || source === 'yue' || source === 'en' || source === 'ja' || source === 'ko' ? source : 'auto';
  }

  /**
   * 合成前的文本准备：目标语言属于可翻译集合（en/ja/ko 及 SoftVoice 的 de/fr/es/it/ru/pt）且原文
   * 不是该语言时，先用配置的翻译模型整段翻译再送合成；译文按「目标语言+原文」缓存（≤200 条 LRU）。
   * 拉丁语系共用拉丁脚本：纯拉丁原文遇拉丁目标语言（en/de/fr/es/it/pt）默认视为已是目标语言，不重复翻译。
   * 未配置翻译模型或翻译失败时按原文合成，并回退为原文语言（不支持的源语言用 auto），避免用外语嗓音硬读原文。
   */
  private async prepareSpeechText(text: string, textLang: SpeechLang): Promise<SpeechPlan> {
    const asIs = (): SpeechPlan => ({ text, lang: textLang, translated: false });
    if (!isTranslateLang(textLang)) return asIs();
    const src = text.trim();
    if (!src) return asIs();
    const source = this.translationSourceOf(src);
    const latinTarget = textLang === 'en' || textLang === 'de' || textLang === 'fr' || textLang === 'es' || textLang === 'it' || textLang === 'pt';
    if (source === textLang || (latinTarget && source === 'en')) return asIs();
    const endpoint = (this.cfg.translateEndpoint ?? '').trim();
    const model = (this.cfg.translateModel ?? '').trim();
    const fallbackLang = this.fallbackSpeechLang(source, textLang);
    if (!endpoint || !model) return { text, lang: fallbackLang, translated: false };
    const key = `${textLang}\n${src}`;
    const cached = this.translationCache.get(key);
    if (cached) {
      // LRU：命中后挪到末尾
      this.translationCache.delete(key);
      this.translationCache.set(key, cached);
      this.log.info('语音译文缓存命中', { to: textLang, inChars: [...src].length });
      return { text: cached, lang: textLang, translated: true };
    }
    const keyName = (this.cfg.translateApiKeySecret ?? '').trim();
    const apiKey = keyName ? this.readHostSecret(keyName) : '';
    const out = await translateTo(src, textLang, { endpoint, apiKey, model }, this.log);
    if (!out) return { text, lang: fallbackLang, translated: false };
    this.translationCache.set(key, out);
    if (this.translationCache.size > 200) {
      const oldest = this.translationCache.keys().next().value;
      if (oldest !== undefined) this.translationCache.delete(oldest);
    }
    this.log.info('语音先翻译再合成', { to: textLang, inChars: [...src].length, outChars: [...out].length });
    return { text: out, lang: textLang, translated: true };
  }

  async start(host: WorldHost): Promise<void> {
    this.log = this.tapLogger(host.log);
    this.host = host;
    this.server = new SovitsServer(this.log, (detail) => this.onServerExit(detail));
    this.gsv = new GsvCppServer(this.log, (detail) => this.onServerExit(detail));
    this.softvoice = new SoftvoiceServer(this.log, (detail) => this.onServerExit(detail));
    this.softvoiceSwitching = false;
    this.softvoicePendingVoiceKey = null;
    this.softvoiceLastSwitchError = null;
    this.softvoiceRunningSpec = null;
    this.softvoiceFailedSpec = null;
    this.softvoiceReloading = false;
    this.stopped = false;
    this.shutdownSnapshot = null;
    this.announced = null;
    this.sleeping = false; this.sleepReason = null;
    this.serviceHeld = false;
    this.appliedWeights = '';
    this.appliedVersion = null;
    this.appliedTarget = null;
    this.weightsFailed = '';
    this.launching = this.cfg.autoStart && this.engineSelected() === 'local'
      && (this.softvoiceActive() || this.gsvActive() || this.backend().kind !== 'remote');
    const gpus = await detectGpus();
    this.cuda = gpus.nvidia;
    this.amd = gpus.amd;
    this.gpu = gpus.vendor;
    this.gpuProbe = gpus.probe;
    this.gpuProbeError = gpus.error;
    // 探测失败和「真没独显」是两回事：一定要留日志，否则自动档静默退回 CPU 时查不出原因。
    if (gpus.probe === 'failed') {
      this.log.warn('显卡探测失败：WMI 被系统拒绝，无法判断有没有独立显卡；请在面板手动选择推理档', { error: gpus.error, smiError: gpus.smiError });
    } else if (!gpus.smiOk) {
      this.log.warn('nvidia-smi 没能执行，NVIDIA 显卡只能按显卡名判断', { error: gpus.smiError, gpu: this.gpu });
    }
    if (this.cfg.tier === 'cuda' && !gpus.nvidia && gpus.probe === 'ok') this.log.warn('配置的是显卡档，但没检测到 NVIDIA 显卡', { gpu: this.gpu });
    if (this.cfg.tier === 'rocm' && gpus.amd.kind !== 'supported') this.log.warn('配置的是 ROCm 档，但没检测到官方支持的 AMD 显卡', { gpu: this.gpu, amd: gpus.amd });
    if (voiceModelNeedsNormalizing(this.cfg.voiceModel)) this.log.warn('配置里的模型版本不是有效值，已按 auto 处理', { voiceModel: this.cfg.voiceModel });
    if ((this.cfg.localBackend ?? '') !== this.localBackend()) this.log.warn('配置里的本地后端不是有效值，已按 PyTorch 处理', { localBackend: this.cfg.localBackend });
    if (normalizeVoiceModel(this.cfg.voiceModel) === 'v5turbo' && this.tier() === 'cpu') this.log.warn('CPU 档跑不动 V5 turbo，已按 V2 Pro Plus 运行', { voiceModel: this.cfg.voiceModel });
    // 旧 QQ 插件（qq-final / NapCat）是来拉 9880 的：接口没开就发不出语音，启动时说一声。
    if (this.cfg.channelVoice && !this.cfg.httpApi) this.log.warn('「其他渠道的语音交给对方插件」开着，但「开放本地语音接口」没开，旧 QQ 插件取不到音频', { httpPort: this.cfg.httpPort });
    // 启动即把当前音色的音频/台本镜像进配置字段：配置页一打开就能看到实际用的文件。
    this.settlePreset();
    // 启动兜底：推理模型与音色权重的版本对不上（手改配置 / 旧配置遗留）时说一声。
    const bad = this.modelMismatch();
    if (bad) this.log.warn('推理模型与音色权重的版本不一致，换音色时会自动对齐', { want: bad.want, current: bad.current });
    this.appliedTextLang = null;
    this.appliedEmotion = null;
    this.syncLanguage(true);
    this.syncEmotionContext();
    // 前缀是在 start 之后才组装的，这里记录当前配置基线；只有之后的变化才请求重建。
    this.appliedPrefixSig = this.prefixConfigSignature();
    this.langTimer = setInterval(() => { this.syncLanguage(); this.syncEmotionContext(); this.syncPrefix(); }, 1000);
    if (this.memoryTimer) clearInterval(this.memoryTimer);
    this.memoryTimer = setInterval(() => { void this.maybeSleepForLowMemory(); }, LOW_MEMORY_POLL_MS);
    this.memoryTimer.unref();
    if (this.launching && this.canStart()) void this.startServer().finally(() => { this.launching = false; });
    else this.launching = false;
    void this.startHttpApi();
  }

  /**
   * 推理服务意外退出。ROCm 档如果是「自动」选出来的，就把它写回 CPU：
   * A 卡第一次真机跑不能卡在一个起不来的档上。显式选了 ROCm 的不动，由面板如实报错。
   */
  private onServerExit(detail: string): void {
    this.announce(false, detail);
    // SoftVoice / gsv.cpp 的退出原因已经在自己的状态里；不要拿它去改 ROCm 推理档。
    if (this.softvoiceActive() || this.gsvActive()) return;
    if (!fallbackToCpu(this.cfg.tier, this.tier())) return;
    this.log.warn('ROCm 推理服务起不来，「自动」档回落到 CPU', { detail });
    this.lastError = detail;
    this.weightsFailed = '';
    this.opts.persist({ tier: 'cpu' });
  }

  /** 可用性变了才推事件;World 刚启动时第一次变为可用也报，因为前缀里写的是「启动中」。 */
  private announce(available: boolean, detail = ''): void {
    if (this.announced === available || !this.host || this.stopped) return;
    this.announced = available;
    const w = stateWords(this.cfg.promptLanguage);
    void this.host.pushEvent({
      type: STATE_EVENT,
      ts: nowIso(this.opts.timezone),
      source: this.id,
      origin: 'internal',
      senderKey: this.id,
      text: available ? w.nowAvailable : w.nowUnavailable(detail),
    }, { trigger: 'piggyback' });
    this.refreshPrefix();
  }

  private readHostSecret(name: string): string {
    try {
      return this.opts.secret?.(name) ?? '';
    } catch (err) {
      if (!this.warnedSecrets.has(name)) {
        this.warnedSecrets.add(name);
        this.log.warn('读取部署密钥失败，按未设置处理', { name, err: err instanceof Error ? err.message : String(err) });
      }
      return '';
    }
  }

  private compatibleHost(): CompatibleHost | null {
    return this.host as CompatibleHost | null;
  }

  /** 宿主有没有 3.0 的可选 `coreApi()`（有没有能力，不取决于此刻 WebUI 是否开着）。 */
  private hasCoreApi(): boolean {
    const host = this.compatibleHost();
    return !!host && typeof host.coreApi === 'function';
  }

  private coreApiTarget(): { url: string; headers: Record<string, string> } | null {
    const host = this.compatibleHost();
    if (!host || typeof host.coreApi !== 'function') return null;
    try {
      const api = host.coreApi();
      return api && typeof api.url === 'string' && api.url ? api : null;
    } catch {
      return null;
    }
  }

  private async coreConfigGroups(timeoutMs = 5000): Promise<CoreConfigGroupEntry[] | null> {
    const api = this.coreApiTarget();
    if (!api) return null;
    const res = await fetch(`${api.url.replace(/\/+$/, '')}/api/config`, {
      headers: api.headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as { groups?: unknown };
    return Array.isArray(data.groups) ? data.groups as CoreConfigGroupEntry[] : [];
  }

  private async coreConfigSet(group: string, values: Record<string, unknown>, timeoutMs = 10_000): Promise<void> {
    const api = this.coreApiTarget();
    if (!api) throw new Error('Core 配置接口不可用');
    const res = await fetch(`${api.url.replace(/\/+$/, '')}/api/config`, {
      method: 'POST',
      headers: { ...api.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ group, values }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({})) as { error?: string };
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  }

  private findQqVoiceGroup(groups: CoreConfigGroupEntry[]): CoreConfigGroupEntry | null {
    return groups.find((g) => g.group.id === 'world:qqbot-voice')
      ?? groups.find((g) => Object.prototype.hasOwnProperty.call(g.values ?? {}, 'worlds.qqbot.voice.enabled'))
      ?? groups.find((g) => !!g.group.schema?.properties && 'worlds.qqbot.voice.enabled' in g.group.schema.properties)
      ?? null;
  }

  /** 工具表/环境提示词依赖的配置指纹；只读内存与预算好的情绪行，不读音频文件。 */
  private prefixConfigSignature(): string {
    const voiceId = this.softvoiceActive() ? this.softvoiceCurrentVoiceKey() : this.currentVoiceId();
    const emotions = emotionsOf(this.cfg.emotions ?? [], voiceId)
      .map((e) => `${e.id}\u001e${e.name}\u001e${e.audio}\u001e${e.text}`)
      .join('\u001f');
    return JSON.stringify([
      this.cfg.promptLanguage, this.cfg.textLang, this.autoTranslate(),
      this.engine(), this.localBackend(),
      this.cfg.shareAudio === true, this.cfg.channelVoice === true, this.cfg.qqbotVoice === true,
      this.cfg.emotionAuto === true, voiceId, emotions,
      this.cfg.voice.preset, this.cfg.voice.audio, this.cfg.voice.text, this.cfg.voice.emotion,
      this.cfg.softvoiceVoiceId ?? '',
      this.cfg.cloudProvider, this.cfg.cloudBaseUrl, this.cfg.cloudRegion, this.cfg.cloudGroupId,
      this.cfg.cloudAppId, this.cfg.cloudCluster, this.cfg.cloudVoiceId, this.cfg.cloudKeyMask,
      this.cfg.translateEndpoint, this.cfg.translateModel, this.cfg.translateApiKeySecret,
    ]);
  }

  /** 配置热改后比较指纹：变了就请宿主重建前缀（Cortico 0.3.0 的 refreshPrefix；老宿主自动跳过）。 */
  private syncPrefix(): void {
    const sig = this.prefixConfigSignature();
    const prev = this.appliedPrefixSig;
    this.appliedPrefixSig = sig;
    if (prev === null || prev === sig) return;
    this.refreshPrefix();
  }

  /** 不等待、不抛错：在工具 handler 里也安全（0.3.0 要求不要等它返回）。 */
  private refreshPrefix(): void {
    const host = this.compatibleHost();
    if (!host || this.stopped || typeof host.refreshPrefix !== 'function') return;
    try {
      const pending = host.refreshPrefix();
      if (pending && typeof pending.catch === 'function') {
        void pending.catch((err: unknown) => {
          this.log.warn('重建系统前缀失败', { err: err instanceof Error ? err.message : String(err) });
        });
      }
    } catch (err) {
      this.log.warn('重建系统前缀失败', { err: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * 语音语言变了就推一条事件。配置页写入不会回调 World（框架没有配置变更钩子），
   * system 前缀又只在会话开始时组装，所以这里每秒对一次配置；启动时也推一次当前规则。
   */
  private syncLanguage(initial = false): void {
    const applied = this.appliedTextLang;
    this.appliedTextLang = this.cfg.textLang;
    if (applied === this.cfg.textLang || !this.host || this.stopped) return;
    const lang = languageWords(this.cfg.promptLanguage, this.cfg.textLang, this.autoTranslate());
    const text = this.cfg.promptLanguage === 'zh'
      ? `${initial ? '当前语音语言' : '语音语言已切换为'}${lang.name}：${lang.rule}`
      : `${initial ? 'Current speech language' : 'The speech language is now'} ${lang.name}: ${lang.rule}`;
    void this.host.pushEvent({
      type: LANGUAGE_EVENT,
      ts: nowIso(this.opts.timezone),
      source: this.id,
      origin: 'internal',
      senderKey: this.id,
      text,
    }, { trigger: 'piggyback' });
  }

  /**
   * 模型自主判断情绪的开关或当前音色可用情绪变化时推一条事件。
   * 宿主只在启动/重载前缀时组装环境段和工具表，配置页/面板热改不会刷新它们，
   * 所以要把当前可用的情绪名称直接告诉模型，否则模型会说没有可填的情绪参数。
   */
  private syncEmotionContext(): void {
    const on = this.cfg.emotionAuto === true;
    const voiceId = this.softvoiceActive() ? this.softvoiceCurrentVoiceKey() : this.currentVoiceId();
    // 每秒轮询只看内存里的配置（不读参考音频文件）；只有开关、音色或情绪配置变了才重新校验并推事件。
    const rows = emotionsOf(this.cfg.emotions ?? [], voiceId)
      .map((e) => `${e.id}\u001e${e.name}\u001e${e.audio}\u001e${e.text}`)
      .join('\u001f');
    const sig = `${on ? '1' : '0'}|${this.cfg.promptLanguage}|${voiceId}|${rows}`;
    const prev = this.appliedEmotion;
    if (prev?.sig === sig) return;
    this.appliedEmotion = { on, sig };
    if (!this.host || this.stopped) return;
    // 启动时只在开启自动情绪时通知；运行中从开变关再补一条关闭通知。
    if (!on && (!prev || prev.on === false)) return;
    const names = this.emotionAutoNames();
    const zh = this.cfg.promptLanguage !== 'en';
    let text: string;
    if (on && names.length) {
      const list = zh ? names.map((name) => `「${name}」`).join('、') : names.join(', ');
      text = zh
        ? `语音情绪自动判断已开启，当前音色可用情绪：${list}。台词明显在演某种情绪（如大笑、哭腔、发火、撒娇的低语）时，在 \`sovits_speak\` 里传 \`emotion\` 为其中一个名称；普通叙述或拿不准就不传。情绪只影响这一句，别为了「有变化」每句都换。`
        : `Model-chosen speech emotions are on. Available emotions for the current voice: ${list}. When a line clearly acts out a feeling (laughing, crying, angry, a soft coaxing whisper), pass one of these names as \`emotion\` to \`sovits_speak\`; omit it for plain narration or when unsure. It only affects that line, so do not switch every line just for variety.`;
    } else if (on) {
      text = zh
        ? '语音情绪自动判断已开启，但当前音色没有可用的情绪参考；`sovits_speak` 暂时不会切换情绪，照常合成基础参考。'
        : 'Model-chosen speech emotions are on, but the current voice has no usable emotion references; `sovits_speak` will keep using the base reference.';
    } else {
      text = zh
        ? '语音情绪自动判断已关闭；`sovits_speak` 不再按句切换情绪，改用手动选中的情绪或基础参考，不要再传 `emotion`。'
        : 'Model-chosen speech emotions are off; `sovits_speak` no longer switches emotions per line (it uses the manually selected emotion or base reference), so do not pass `emotion`.';
    }
    void this.host.pushEvent({
      type: EMOTION_EVENT,
      ts: nowIso(this.opts.timezone),
      source: this.id,
      origin: 'internal',
      senderKey: this.id,
      text,
    }, { trigger: 'piggyback' });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.shutdownSnapshot = null;
    if (this.langTimer) clearInterval(this.langTimer);
    this.langTimer = undefined;
    if (this.memoryTimer) clearInterval(this.memoryTimer);
    this.memoryTimer = undefined;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.emotionWarmTimer) clearTimeout(this.emotionWarmTimer);
    this.emotionWarmTimer = undefined;
    if (this.softvoiceReconcileTimer) clearTimeout(this.softvoiceReconcileTimer);
    this.softvoiceReconcileTimer = undefined;
    this.softvoiceRunningSpec = null;
    this.softvoiceFailedSpec = null;
    this.sleeping = false; this.sleepReason = null;
    this.hush();
    this.player.close();
    this.runtime.cancel();
    this.weights.cancel();
    this.gsvJob.cancel();
    this.softvoiceJob.cancel();
    this.softvoicePortableJob.cancel();
    const api = this.httpTts;
    this.httpTts = null;
    this.httpApiIssue = null;
    let http: 'closed' | 'absent' | 'live' = api ? 'live' : 'absent';
    if (api) {
      try {
        await api.close();
        http = 'closed';
      } catch (err) {
        this.log.warn('本机语音 HTTP 接口关闭失败', { err: err instanceof Error ? err.message : String(err) });
      }
    }
    await Promise.all([this.server.stop(), this.gsv.stop(), this.softvoice.stop()]);
    const engine = this.engine();
    const localBackend = this.localBackend();
    const externalGsv = engine === 'local' && localBackend === 'gsv-cpp' && !!this.cfg.gsvCppUrl.trim();
    const externalServer = engine === 'local' && localBackend === 'torch' && this.backend().kind === 'remote';
    const stopped = this.server.state().phase === 'stopped'
      && this.gsv.state().phase === 'stopped'
      && this.softvoice.state().phase === 'stopped';
    this.shutdownSnapshot = {
      service: externalGsv || externalServer
        ? 'external'
        : engine !== 'local'
          ? 'absent'
          : stopped ? 'stopped' : 'live',
      http,
    };
  }

  /** 关机核验：只读 stop() 缓存的快照，不重新访问进程或网络。 */
  shutdownVerification(language: Language): readonly ShutdownExternalCheck[] {
    const snapshot = this.shutdownSnapshot;
    if (!snapshot) return [];
    const w = shutdownWords(language);
    const service: ShutdownExternalCheck = (() => {
      const base = { key: 'gpt-sovits.local-service', label: w.serviceLabel };
      if (snapshot.service === 'stopped') return { ...base, status: 'verified-ended', detail: w.serviceStopped, manualAction: '' };
      if (snapshot.service === 'absent') return { ...base, status: 'verified-ended', detail: w.serviceAbsent, manualAction: '' };
      if (snapshot.service === 'external') return { ...base, status: 'verified-ended', detail: w.serviceExternal, manualAction: '' };
      return { ...base, status: 'still-live', detail: w.serviceLive, manualAction: w.serviceManual };
    })();
    const httpCheck: ShutdownExternalCheck = (() => {
      const base = { key: 'gpt-sovits.http-api', label: w.httpLabel };
      if (snapshot.http === 'closed') return { ...base, status: 'verified-ended', detail: w.httpClosed, manualAction: '' };
      if (snapshot.http === 'absent') return { ...base, status: 'verified-ended', detail: w.httpAbsent, manualAction: '' };
      return { ...base, status: 'still-live', detail: w.httpLive, manualAction: w.httpManual };
    })();
    return [service, httpCheck];
  }

  /** 起「给其他插件取音频」的本地接口；没开或已经在跑就不做。 */
  private async startHttpApi(): Promise<void> {
    if (this.stopped || !this.cfg.httpApi || this.httpTts || this.httpApiStarting) return;
    this.httpApiStarting = true;
    const port = this.cfg.httpPort || 9880;
    try {
      this.httpTts = await startHttpTts({
        port,
        token: this.cfg.httpToken,
        deps: {
          synthesize: (job, signal) => this.synthesizeForApi(job, signal),
          sing: (lyrics, signal) => this.singViaSinger(lyrics, signal),
          post: (wav) => this.rvc.convert(wav),
          ready: () => this.apiReady(),
          stateText: () => this.stateFor(stateWords('en')),
          log: this.log,
        },
      });
      this.httpApiIssue = null;
      this.httpTokenInUse = (this.cfg.httpToken ?? '').trim();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException | null)?.code;
      this.httpApiIssue = { kind: code === 'EADDRINUSE' ? 'port' : 'failed', port, detail };
      this.log.warn('HTTP 语音接口没起来，其他插件取不到音频', { err: detail, port });
    } finally {
      this.httpApiStarting = false;
    }
  }

  /**
   * 开关、端口或令牌在面板上改了就立即照做：关掉就真的停，改端口/令牌就重绑。
   * 不轮询配置，避免端口被占时每秒重试刷日志。
   */
  private async reconcileHttpApi(): Promise<void> {
    if (this.stopped) return;
    const port = this.cfg.httpPort || 9880;
    const running = this.httpTts;
    if (!this.cfg.httpApi) {
      this.httpTts = null;
      this.httpApiIssue = null;
      this.httpTokenInUse = '';
      if (running) await running.close();
      return;
    }
    // 令牌只在绑定时读取，改了也要重绑才能生效。
    if (running && (running.port !== port || this.httpTokenInUse !== this.cfg.httpToken.trim())) {
      this.httpTts = null;
      await running.close();
    }
    if (!this.httpTts) await this.startHttpApi();
  }

  /** 面板读的真实状态：开关、配置端口、实际监听端口，以及没起来的原因。 */
  private httpApiState(): unknown {
    const port = this.cfg.httpPort || 9880;
    const issue = this.httpApiIssue;
    return {
      enabled: !!this.cfg.httpApi,
      port,
      listening: !!this.httpTts,
      listeningPort: this.httpTts?.port ?? null,
      issue,
      // 撞的是本插件自己填的推理地址（api_v2 默认也在 9880）时，提示要说得更具体。
      selfConflict: issue?.kind === 'port' && this.inferenceOnPort(port),
    };
  }

  /** 本机推理服务是否就在这个端口上（远端填了别的机器不算）。 */
  private inferenceOnPort(port: number): boolean {
    const backend = this.backend();
    const target = backend.kind === 'remote' ? backend.url : this.server.state().url;
    if (!target) return false;
    try {
      const u = new URL(target);
      const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '0.0.0.0' || u.hostname === '::1';
      return loopback && Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === port;
    } catch {
      return false;
    }
  }

  /** 接口此刻能不能接活：云端看密钥/音色；本地看服务或冷启动能力；不启用永远不可用。 */
  private apiReady(): boolean {
    const engine = this.engine();
    if (engine === 'none') return false;
    if (engine === 'cloud') return this.cloudReady();
    if (this.softvoiceActive()) return this.softvoiceIssue() === null && (!!this.url() || this.canStart());

    return !!this.url() || this.canStart();
  }

  /**
   * HTTP 接口要的一句音频：用点名或当前的音色合成，只回 WAV —— 不播放、不进播放队列。
   * 服务没起（冷启动）或睡着了都先拉起来；失败抛错，由接口回 502。
   */
  private async synthesizeForApi(job: TtsJob, signal: AbortSignal): Promise<SynthResult> {
    const lineLang = job.lang ?? this.cfg.textLang;
    if (this.engine() === 'none') throw new Error(`voice unavailable: ${this.stateFor(stateWords('en'))}`);
    if (this.softvoiceActive()) this.validateSoftvoiceLanguages(job.text, lineLang);
    else this.assertEngineLanguage(job.text, lineLang);
    // 云端：音色由 cloudVoiceId 决定，调用方点名的本地音色/参考音频不参与。
    if (this.engine() === 'cloud') {
      if (!this.cloudReady()) throw new Error(`cloud not ready: ${this.cloudIssue()}`);
      const t0 = Date.now();
      const plan = await this.prepareSpeechText(job.text, lineLang);
      const audio = await this.synthCloudLine(plan.text, signal, plan.lang);
      return { wav: audio.wav, firstMs: Date.now() - t0, totalMs: Date.now() - t0 };
    }
    if (this.softvoiceActive()) return this.synthesizeForApiSoftvoice(job, signal, lineLang);
    // `voice` 是调用方明确点名；`voice_desc`（VoxCPM 形状）只是描述，能对上已知音色才采用。
    let voice = this.voiceByName(job.voice)
      ?? (job.voiceHint ? this.voiceByName(job.voiceHint, false) : null)
      ?? this.voice();
    if (!voice) throw new Error(this.voiceIssue ?? 'no reference audio is set');
    // 显式 emotion 优先于面板选中：qq-final 的「TTS 额外参数」就是走这里。
    // 规则：给了 voice 就只认显式 emotion；voice 留空才沿用当前音色的手动情绪。
    const wantedEmotion = (job.emotion ?? '').trim();
    if (wantedEmotion) {
      const found = voice.preset ? this.emotionFor(voice.preset, wantedEmotion) : null;
      if (found) voice = { audio: found.audio, text: found.text, preset: voice.preset, emotion: found.id };
      else this.log.warn('HTTP 点名的情绪认不出，用基础参考', { voice: voice.preset ?? '', emotion: wantedEmotion });
    }
    // 「其他插件来取音频」不该挑时间：没起就起，睡着就叫醒。以前只在休眠时唤醒，
    // 进程刚起来、引擎还没起过的冷启动场景（autoStart 关着）会一直回 503。
    if (!this.url() && this.canStart()) {
      this.sleeping = false; this.sleepReason = null;
      this.log.info('语音接口来人取音频，这就把推理服务拉起来');
      await this.startServer();
    }
    const url = this.url();
    if (!url) throw new Error(`voice not ready: ${this.stateFor(stateWords('en'))}`);
    const gain = this.backend().kind === 'remote' || this.gsvActive() || this.softvoiceActive() ? 1 : OUTPUT_GAIN[this.version()];
    const plan = await this.prepareSpeechText(job.text, lineLang);
    const spoken = plan.text;
    const req = this.request(spoken, voice, plan.lang) as SynthRequest;
    const chunks: Buffer[] = [];
    let rate = 0;
    let audioMs = 0;
    // 从收到请求算起：冷启动拉服务也算进去，调用方要的就是「等多久才有声音」。
    const started = Date.now();
    let firstMs: number | undefined;
    const asked: SynthRequest = {
      ...req,
      ...(typeof job.speed === 'number' && job.speed > 0 ? { speed: job.speed } : {}),
      ...(typeof job.seed === 'number' && job.seed >= 0 ? { seed: job.seed } : {}),
    };
    for await (const c of this.synthStream(url, asked, signal)) {
      if (firstMs === undefined) firstMs = Date.now() - started;
      rate = c.sampleRate;
      audioMs += (c.pcm.length / 2 / c.sampleRate) * 1000;
      chunks.push(applyGain(c.pcm, gain));
    }
    if (!chunks.length) throw new Error('synthesized nothing');
    // 本机 HTTP 语音接口（QQ 等渠道）也是完整本地合成：同样计入实测窗口，
    // 否则只走接口的用户永远收集不到样本。
    this.recordRtfSample({
      chars: spoken.length,
      audioMs,
      synthMs: Date.now() - started,
      firstMs: firstMs ?? 0,
      retried: false,
      aborted: signal.aborted,
    });
    return { wav: wavBytes(Buffer.concat(chunks), rate), firstMs, totalMs: Date.now() - started };
  }

  /** SoftVoice 的 HTTP /tts 路径：不要求 GPT voice；忽略 voice/speed/seed 并记录。 */
  private async synthesizeForApiSoftvoice(job: TtsJob, signal: AbortSignal, lineLang: SpeechLang): Promise<SynthResult> {
    if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
    const issue = this.softvoiceIssue();
    if (issue) throw new Error(issue);
    // 语言校验放在翻译/拉起服务之前，明确不支持的语言不重试（错误已由 synthesizeForApi 早校验过）。
    try {
      this.validateSoftvoiceLanguages(job.text, lineLang);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
    const namedVoice = (job.voice ?? '').trim();
    if (namedVoice && namedVoice !== 'builtin' && namedVoice !== this.softvoiceVoiceKey()) {
      const currentName = (() => { try { return this.softvoicePack()?.name ?? ''; } catch { return ''; } })();
      if (namedVoice !== currentName) {
        this.log.warn('SoftVoice 下 HTTP 接口的 voice 参数不生效，使用当前音色', { voice: namedVoice, current: this.softvoiceVoiceKey() || 'builtin' });
      }
    }
    if (typeof job.speed === 'number' && job.speed > 0) {
      this.log.warn('SoftVoice 下 HTTP 接口的 speed 参数不生效，已忽略', { speed: job.speed });
    }
    if (typeof job.seed === 'number' && job.seed >= 0) {
      this.log.warn('SoftVoice 下 HTTP 接口的 seed 参数不生效，已忽略', { seed: job.seed });
    }
    if (!this.url() && this.canStart()) {
      this.sleeping = false; this.sleepReason = null;
      this.log.info('语音接口来人取音频，这就把 SoftVoice 推理服务拉起来');
      await this.startServer();
    }
    if (!this.url()) throw new Error(`voice not ready: ${this.stateFor(stateWords('en'))}`);
    const plan = await this.prepareSpeechText(job.text, lineLang);
    const spoken = plan.text;
    const setting = synthLangFor(spoken, plan.lang);
    const explicitEmotion = (job.emotion ?? '').trim();
    let softEmotion: string | undefined;
    if (explicitEmotion) {
      const found = this.softvoiceEmotionFor(explicitEmotion);
      if (found) softEmotion = found.id;
      else this.log.warn('SoftVoice HTTP 接口点名的情绪认不出，用基础参考', { emotion: explicitEmotion });
    } else if (!this.cfg.emotionAuto) {
      const manual = this.softvoiceSelectedEmotion();
      if (manual) softEmotion = manual;
    }
    const started = Date.now();
    let firstMs: number | undefined;
    const run = async (isRetry: boolean): Promise<SynthResult> => {
      const chunks: Buffer[] = [];
      let rate = 24_000;
      let audioMs = 0;
      let softRetried = false;
      let softCacheHit = false;
      for await (const c of this.softvoice.synthesize(spoken, setting, signal, softEmotion)) {
        if (firstMs === undefined) firstMs = Date.now() - started;
        if ((c as LineChunk).retried === true) softRetried = true;
        if ((c as LineChunk).cacheHit === true) softCacheHit = true;
        rate = c.sampleRate;
        audioMs += (c.pcm.length / 2 / c.sampleRate) * 1000;
        chunks.push(c.pcm);
      }
      if (!chunks.length) throw new Error('synthesized nothing');
      this.recordRtfSample({
        chars: spoken.length,
        audioMs,
        synthMs: Date.now() - started,
        firstMs: firstMs ?? 0,
        retried: isRetry || softRetried,
        cacheHit: softCacheHit,
        aborted: signal.aborted,
      });
      return { wav: wavBytes(Buffer.concat(chunks), rate), firstMs, totalMs: Date.now() - started };
    };
    try {
      return await run(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!signal.aborted && (isConnectionDrop(message) || /SoftVoice 连接失败/.test(message))) {
        this.log.warn('SoftVoice HTTP 接口连接断开，重试一次', { err: message });
        return run(true);
      }
      throw err;
    }
  }

  /**
   * 把一句歌词交给 DiffSinger 唱歌插件（默认 127.0.0.1:9882），只回 WAV。
   * 没配地址、插件没装、引擎没就绪都直接抛错，由 HTTP 接口退回普通语音。
   */
  private async singViaSinger(lyrics: string, signal: AbortSignal): Promise<Buffer> {
    const base = (this.cfg.singUrl ?? '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('sing endpoint is not configured');
    const res = await fetch(`${base}/sing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lyrics }),
      signal,
    });
    if (!res.ok) {
      const why = await res.text().catch(() => '');
      throw new Error(`sing HTTP ${res.status}${why ? `: ${why.slice(0, 160)}` : ''}`);
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (!audio.length) throw new Error('sing returned empty audio');
    return audio;
  }

  /** 接口点名的音色：自定义音色的 id 或名字、预设 id（xll/dfy）；认不出返回 null。
   *  `warn` 为 false 用于 `voice_desc` 这种描述性文字：对不上就安静地用当前音色。 */
  private voiceByName(name?: string, warn = true): VoiceRef | null {
    const want = (name ?? '').trim().toLowerCase();
    if (!want) return null;
    const custom = (this.cfg.voices ?? []).find((v) => v.id === name || v.name.toLowerCase() === want);
    if (custom?.audio) {
      if (!existsSync(custom.audio)) {
        if (warn) this.log.warn('HTTP 语音接口点名的自定义音色缺参考音频，用当前音色', { voice: name });
      } else if (!referenceIssue(custom.audio)) return { audio: custom.audio, text: custom.text, preset: custom.id, emotion: null };
    }
    const preset = VOICE_PRESETS.find((p) => p === want);
    if (preset) {
      const f = presetFiles(preset, this.cfg.textLang);
      if (existsSync(f.audio) && existsSync(f.text)) return { audio: f.audio, text: readText(f.text), preset, emotion: null };
    }
    if (warn) this.log.warn('HTTP 语音接口点名的音色认不出，用当前音色', { voice: name });
    return null;
  }

  /** 本机服务要的东西都在。 */
  /** 本地资源是否已装好（不看训练维护开关）；「已停止」和「未安装」的文案靠它区分。 */
  private localResourcesReady(): boolean {
    if (this.softvoiceActive()) {
      const report = this.softvoiceReport();
      return softvoicePlatformSupported() && !!this.softvoiceRuntimeDir()
        && report?.ok === true && this.softvoicePackIssue() === null
        && !(report.speechOnly && this.softvoiceVoiceKey());
    }
    if (this.gsvActive()) return !!this.cfg.gsvCppUrl.trim() || this.gsvReport()?.ok === true;
    const b = this.backend();
    if (b.kind === 'remote') return false;
    if (b.kind === 'own') return isRuntimeDir(b.dir);
    return this.runtime.status().phase === 'ready' && this.weights.baseReady();
  }

  private canStart(): boolean {
    if (this.maintaining) return false;
    return this.localResourcesReady();
  }

  /** 启动本机服务并预热；同一时间只跑一次（休眠唤醒、面板按钮、World 启动都可能触发）。 */
  private startServer(): Promise<void> {
    if (this.maintaining) return Promise.resolve();
    if (this.startingServer) return this.startingServer;
    this.startingServer = this.launchServer().finally(() => { this.startingServer = null; });
    return this.startingServer;
  }

  /**
   * 桌宠 / 对话页说话前的「先拉起再执行」：服务没起（随机启动关着、闲置回收、
   * 意外退出）就先启动并等预热完成；手动点过「停止」则不覆盖。
   */
  private async ensureLocalReadyForTool(timeoutMs = 90_000): Promise<{ ok: boolean; reason?: string }> {
    if (this.url()) return { ok: true };
    if (this.stopped) return { ok: false, reason: 'the voice world is stopped' };
    if (this.maintaining) return { ok: false, reason: 'the runtime is being replaced; try again when installation finishes' };
    if (this.serviceHeld) return { ok: false, reason: 'the local engine was stopped manually; start it on the Voice page first' };
    if (!this.softvoiceActive() && this.backend().kind === 'remote') {
      return { ok: false, reason: `the configured service is not ready (${this.server.state().detail ?? 'no response'})` };
    }
    if (!this.canStart()) return { ok: false, reason: this.stateFor(stateWords('en')) };
    let timeout = '';
    try {
      await Promise.race([
        this.startServer(),
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`the local engine did not become ready within ${Math.round(timeoutMs / 1000)} s`)),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      timeout = err instanceof Error ? err.message : String(err);
    }
    if (this.url()) return { ok: true };
    const detail = this.softvoiceActive()
      ? this.softvoice.state().detail
      : this.gsvActive()
        ? this.gsv.state().detail
        : this.server.state().detail || this.lastError || timeout;
    return { ok: false, reason: detail || this.stateFor(stateWords('en')) };
  }

  private async launchServer(): Promise<void> {
    if (this.stopped) return;
    // 服务刚起（含闲置停服后重新拉起）的第一句是冷启动，不进实测窗口。
    this.statsColdStart = true;
    if (this.softvoiceActive()) {
      await this.launchSoftvoice();
      this.armIdle();
      return;
    }
    if (this.gsvActive()) {
      this.sleeping = false; this.sleepReason = null;
      this.warmed = false;
      // 预设参考音频随包发在 assets/voices；自定义音色可能在任何目录。都要放行给 gsv_server。
      const voice = this.voice();
      const allow = [...new Set([
        join(this.opts.dataDir, 'voices'),
        PRESET_VOICE_DIR,
        ...(voice ? [dirname(voice.audio)] : []),
      ])];
      this.gsvAllowedDirs = new Set(allow);
      await this.gsv.start({
        dir: this.gsvDir(),
        device: normalizeGsvDevice(this.cfg.gsvCppDevice),
        dataDir: this.opts.dataDir,
        allowPaths: allow,
        externalUrl: this.cfg.gsvCppUrl.trim(),
      });
      await this.warmUp();
      this.armIdle();
      return;
    }
    const b = this.backend();
    if (b.kind === 'remote') return;
    this.sleeping = false; this.sleepReason = null;
    this.warmed = false;
    const trained = this.trained().weights;
    const gfx = this.amd.kind === 'supported' ? this.amd.gpu.gfx : null;
    let miopenMode = this.readMiopenMode();
    const spec = {
      runtimeDir: b.dir,
      weightsDir: b.kind === 'managed' ? this.weights.dir() : null,
      tier: this.tier(),
      version: this.version(),
      trained,
      dataDir: this.opts.dataDir,
      patchRuntime: b.kind === 'managed',
      maxVramGb: this.cfg.maxVramGb ?? VRAM_CAP_DEFAULT_GB,
      gfx,
      deviceIndex: this.torchDeviceIndex(),
      miopenFindMode: miopenMode,
    };
    await this.server.start(spec);
    // yaml 里已经是这组权重，启动即加载，不必再调一遍换权重的接口。
    this.appliedVersion = this.version();
    this.appliedWeights = this.weightsSignature();
    this.appliedTarget = trained ?? this.baseTarget();
    this.weightsFailed = '';
    const failure = await this.warmUp();
    // ROCm 上 FAST 的 immediate fallback 在部分架构（如 gfx1101）会选到坏 solver。
    // 预热已经报出 MIOpen 内部错误时，自动换 HYBRID 重来一次；成功后按显卡记住。
    const fallback = failure ? miopenFallbackMode(this.tier(), miopenMode, failure) : null;
    if (fallback) {
      this.log.warn('ROCm 预热报 MIOpen 内部错误，改用 HYBRID 重试', { gfx, err: failure });
      await this.server.stop();
      miopenMode = fallback;
      await this.server.start({ ...spec, miopenFindMode: miopenMode });
      const retry = await this.warmUp();
      if (retry) {
        this.log.warn('ROCm HYBRID 预热仍失败', { gfx, err: retry });
      } else {
        this.rememberMiopenMode(miopenMode);
        this.log.info('ROCm MIOpen 搜索模式已切到 HYBRID 并记住', { gfx });
      }
    }
    this.armIdle();
  }

  /** 由当前配置与指定音色 key 构造 worker 启动 spec；目录/音色包无效时抛出。 */
  private softvoiceSpecFor(key: string): SoftvoiceStartSpec {
    const root = this.softvoiceRuntimeDir();
    if (!root) throw new Error('还没有选择 SoftVoice 完整运行时目录，也没有安装托管运行时');
    const report = inspectSoftvoiceRuntime(root);
    if (!report.ok) throw new Error(report.problem ?? 'SoftVoice 完整运行时不可用');
    this.softvoicePresets();
    if (report.speechOnly && key) throw new Error('便携运行时只支持内置音色；请改用完整运行时，或切回内置音色');
    let voicePackDir: string | null = null;
    if (key) voicePackDir = readSoftvoicePack(this.opts.dataDir, key).dir;
    const voiceKey = key || 'builtin';
    const hasEmotions = !report.speechOnly && emotionsOf(this.cfg.emotions ?? [], voiceKey).some((e) => existsSync(e.audio));
    return {
      dir: root,
      voiceKey,
      voicePackDir,
      device: (this.cfg.softvoiceDevice ?? '').trim() || undefined,
      refPadFrames: normalizeSoftvoicePad(this.cfg.softvoiceRefPadFrames),
      flashAttention: this.cfg.softvoiceFlashAttention === true,
      cache: this.cfg.softvoiceCache === true,
      gateMode: normalizeSoftvoiceGate(this.cfg.softvoiceGateMode),
      headTrimMs: normalizeSoftvoiceHeadTrim(this.cfg.softvoiceHeadTrimMs),
      verifyCacheDir: join(this.opts.dataDir, 'softvoice', 'verify-cache'),
      emotionsManifest: hasEmotions ? this.softvoiceEmotionManifestPath(voiceKey) : null,
      emotionsDigest: report.speechOnly ? '' : this.softvoiceEmotionDigest(voiceKey),
    };
  }

  /** 启动 SoftVoice worker；失败时状态留在 SoftvoiceServer 里，不自动切回其他引擎。 */
  private async launchSoftvoice(): Promise<void> {
    if (this.stopped) return;
    this.sleeping = false; this.sleepReason = null;
    this.warmed = false;
    const issue = this.softvoiceIssue();
    if (issue) {
      this.lastError = issue;
      this.log.warn('SoftVoice 无法启动', { reason: issue });
      return;
    }
    const key = this.softvoiceVoiceKey();
    let spec: SoftvoiceStartSpec;
    try {
      spec = this.softvoiceSpecFor(key);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.log.warn('SoftVoice 无法启动', { key, err: message });
      return;
    }
    this.writeSoftvoiceEmotionManifest(spec.voiceKey || 'builtin');
    await this.softvoice.start(spec);
    const st = this.softvoice.state();
    if (st.phase !== 'ready' || !st.url) {
      this.lastError = st.detail ?? this.lastError;
      this.softvoiceRunningSpec = null;
      return;
    }
    this.softvoiceRunningSpec = spec;
    this.softvoiceFailedSpec = null;
    this.softvoiceLastSwitchError = null;
    this.warmed = true;
    this.lastError = null;
    this.log.info('SoftVoice 服务就绪', { url: st.url, voice: st.voiceKey, ms: st.startMs });
    this.announce(true);
    this.armIdle();
  }

  /**
   * 事务性切换 SoftVoice worker spec（音色切换或配置变更重载）：
   * 中断当前播放并清队列 → 停旧 worker → 启候选 worker → 健康通过才提交；
   * 候选失败则尝试旧 spec 回退，配置/音色选择保持不变。
   */
  private async applySoftvoiceSpec(
    nextSpec: SoftvoiceStartSpec,
    opts: { persistVoiceId?: string; reason: string },
  ): Promise<boolean> {
    if (this.softvoiceSwitching || this.softvoiceReloading) throw new Error('正在切换 SoftVoice 音色，请稍后');
    if (!this.softvoiceActive()) throw new Error('当前未选择 SoftVoice 引擎，无法切换音色');
    const oldSpec = this.softvoiceRunningSpec ?? (() => {
      try { return this.softvoiceSpecFor(this.softvoiceVoiceKey()); } catch { return null; }
    })();
    const nextFp = softvoiceSpecFingerprint(nextSpec);
    this.softvoiceSwitching = true;
    this.softvoiceReloading = true;
    this.softvoicePendingVoiceKey = nextSpec.voiceKey ?? 'builtin';
    this.softvoiceLastSwitchError = null;
    this.hush();
    this.sleeping = false; this.sleepReason = null;
    this.warmed = false;
    try {
      // 先停旧 worker（同时中止当前 HTTP 请求），再启候选。
      await this.softvoice.stop();
      let candidateError = '';
      try {
        this.writeSoftvoiceEmotionManifest(nextSpec.voiceKey || 'builtin');
        await this.softvoice.start(nextSpec);
        const st = this.softvoice.state();
        if (st.phase === 'ready' && st.url) {
          this.softvoiceRunningSpec = nextSpec;
          this.softvoiceFailedSpec = null;
          this.softvoiceLastSwitchError = null;
          this.softvoicePendingVoiceKey = null;
          if (opts.persistVoiceId !== undefined) this.opts.persist({ softvoiceVoiceId: opts.persistVoiceId });
          this.rtfWindows.softvoice.reset();
          this.statsColdStart = true;
          this.warmed = true;
          this.serviceHeld = false;
          this.lastError = null;
          this.log.info('SoftVoice 音色切换成功', { reason: opts.reason, voice: st.voiceKey, ms: st.startMs });
          this.announce(true);
          return true;
        }
        candidateError = st.detail ?? '候选 worker 未就绪';
      } catch (err) {
        candidateError = err instanceof Error ? err.message : String(err);
      }
      // 候选失败：杀候选，尝试旧 spec 回退。
      await this.softvoice.stop();
      let rollbackError = '';
      if (oldSpec) {
        try {
          this.writeSoftvoiceEmotionManifest(oldSpec.voiceKey || 'builtin');
          await this.softvoice.start(oldSpec);
          const oldSt = this.softvoice.state();
          if (oldSt.phase === 'ready' && oldSt.url) {
            this.softvoiceRunningSpec = oldSpec;
            this.softvoicePendingVoiceKey = null;
            this.softvoiceSwitching = false;
            this.softvoiceFailedSpec = nextFp;
            this.warmed = true;
            this.softvoiceLastSwitchError = `切换失败，已回退到旧音色：${candidateError}`;
            this.log.warn('SoftVoice 切换失败，已回退到旧音色', { reason: opts.reason, err: candidateError });
            this.announce(true);
            return false;
          }
          rollbackError = oldSt.detail ?? '旧 worker 未就绪';
        } catch (err) {
          rollbackError = err instanceof Error ? err.message : String(err);
        }
      } else {
        rollbackError = '没有可用的旧 worker spec';
      }
      await this.softvoice.stop();
      this.softvoiceRunningSpec = null;
      this.softvoicePendingVoiceKey = null;
      this.softvoiceSwitching = false;
      this.softvoiceFailedSpec = nextFp;
      this.warmed = false;
      this.softvoiceLastSwitchError = `切换失败且旧音色也未能恢复：${candidateError}${rollbackError ? `；${rollbackError}` : ''}`;
      this.lastError = this.softvoiceLastSwitchError;
      this.log.warn('SoftVoice 切换失败且旧音色恢复失败', { reason: opts.reason, err: candidateError, rollbackError });
      return false;
    } finally {
      this.softvoiceReloading = false;
      this.softvoiceSwitching = false;
      this.softvoicePendingVoiceKey = null;
    }
  }

  /** 面板「使用此音色」：选择内置或已有音色包，成功才写入 softvoiceVoiceId；运行中优先热切换参考。 */
  private async useSoftvoiceVoice(rawKey: string): Promise<PanelState> {
    if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
    if (!this.softvoiceActive()) throw new Error('请先选择 SoftVoice 引擎');
    const trimmed = rawKey.trim();
    const key = trimmed === 'builtin' ? '' : trimmed;
    this.softvoicePresets();
    if (key && this.softvoiceReport()?.speechOnly) {
      throw new Error('便携运行时只支持内置音色；请改用完整运行时，或切回内置音色');
    }
    if (key) readSoftvoicePack(this.opts.dataDir, key); // 不存在/损坏直接抛出
    const prevKey = this.softvoiceVoiceKey();
    let spec: SoftvoiceStartSpec;
    try {
      spec = this.softvoiceSpecFor(key);
    } catch (err) {
      this.softvoiceLastSwitchError = err instanceof Error ? err.message : String(err);
      throw err;
    }
    const running = this.softvoiceRunningSpec;
    if (key === prevKey && this.softvoice.state().phase === 'ready' && this.warmed
      && running && softvoiceSpecFingerprint(running) === softvoiceSpecFingerprint(spec)) {
      this.softvoiceLastSwitchError = null;
      return this.panelState();
    }
    // 同一音色但配置指纹有变化（如情绪清单热切换失败后想重试）也要继续走切换，而不是提前返回。
    this.softvoiceFailedSpec = null;
    const canHot = this.softvoice.state().phase === 'ready'
      && this.softvoiceRunningSpec !== null
      && softvoiceCanHotSwitch(this.softvoiceRunningSpec, spec);
    if (canHot) {
      await this.hotSwitchSoftvoiceSpec(spec, { persistVoiceId: key, reason: 'voice-switch' });
      return this.panelState();
    }
    await this.applySoftvoiceSpec(spec, { persistVoiceId: key, reason: 'voice-switch' });
    return this.panelState();
  }

  /**
   * 运行中热切换参考（基础音色/情绪清单）：不停止 worker、不重载模型、不重新预热。
   * 失败时保持旧参考与旧配置不变；引擎参数变化仍由 applySoftvoiceSpec 走重载。
   */
  private async hotSwitchSoftvoiceSpec(
    nextSpec: SoftvoiceStartSpec,
    opts: { persistVoiceId?: string; reason: string },
  ): Promise<boolean> {
    if (this.softvoiceSwitching || this.softvoiceReloading) throw new Error('正在切换 SoftVoice 音色，请稍后');
    if (!this.softvoiceActive()) throw new Error('当前未选择 SoftVoice 引擎，无法切换音色');
    const oldSpec = this.softvoiceRunningSpec;
    if (!oldSpec || this.softvoice.state().phase !== 'ready') {
      return this.applySoftvoiceSpec(nextSpec, opts);
    }
    this.softvoiceSwitching = true;
    this.softvoiceReloading = true;
    this.softvoicePendingVoiceKey = nextSpec.voiceKey || 'builtin';
    this.softvoiceLastSwitchError = null;
    this.hush();
    this.sleeping = false; this.sleepReason = null;
    try {
      this.writeSoftvoiceEmotionManifest(nextSpec.voiceKey || 'builtin');
      await this.softvoice.switchVoice({
        voiceKey: nextSpec.voiceKey || 'builtin',
        voicePackDir: nextSpec.voicePackDir ?? '',
        emotionsManifest: nextSpec.emotionsManifest ?? '',
      });
      const st = this.softvoice.state();
      if (st.phase !== 'ready') throw new Error(st.detail ?? '热切换后 worker 未就绪');
      this.softvoiceRunningSpec = nextSpec;
      this.softvoiceFailedSpec = null;
      this.softvoiceLastSwitchError = null;
      this.softvoicePendingVoiceKey = null;
      if (opts.persistVoiceId !== undefined) this.opts.persist({ softvoiceVoiceId: opts.persistVoiceId });
      if ((oldSpec.voiceKey || 'builtin') !== (nextSpec.voiceKey || 'builtin')) {
        // 不同音色的 RTF/首包口径分开统计；worker 仍热，不算冷启动。
        this.rtfWindows.softvoice.reset();
      }
      this.warmed = true;
      this.serviceHeld = false;
      this.lastError = null;
      this.log.info('SoftVoice 参考热切换成功', { reason: opts.reason, voice: st.voiceKey });
      this.announce(true);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.softvoiceLastSwitchError = `切换失败，已保留旧音色：${message}`;
      // 防止面板轮询触发的配置变化每 500ms 反复重试同一个失败 spec。
      this.softvoiceFailedSpec = softvoiceSpecFingerprint(nextSpec);
      this.softvoicePendingVoiceKey = null;
      this.log.warn('SoftVoice 参考热切换失败，保留旧音色', { reason: opts.reason, err: message });
      this.announce(true);
      return false;
    } finally {
      this.softvoiceReloading = false;
      this.softvoiceSwitching = false;
      this.softvoicePendingVoiceKey = null;
    }
  }

  /** 面板轮询/配置页热改时比较运行中 spec 指纹，变化则防抖重载。 */
  private reconcileSoftvoiceConfig(): void {
    if (!this.softvoiceActive() || this.softvoiceSwitching || this.softvoiceReloading || this.stopped) return;
    if (this.softvoiceReconcileTimer) return;
    if (this.softvoice.state().phase !== 'ready' || !this.softvoiceRunningSpec) return;
    let desired: SoftvoiceStartSpec;
    try {
      desired = this.softvoiceSpecFor(this.softvoiceVoiceKey());
    } catch {
      return;
    }
    const runningFp = softvoiceSpecFingerprint(this.softvoiceRunningSpec);
    const desiredFp = softvoiceSpecFingerprint(desired);
    if (desiredFp === runningFp || desiredFp === this.softvoiceFailedSpec) return;
    this.softvoiceReconcileTimer = setTimeout(() => {
      this.softvoiceReconcileTimer = undefined;
      if (!this.softvoiceActive() || this.stopped || this.softvoiceSwitching || this.softvoiceReloading) return;
      if (this.softvoice.state().phase !== 'ready' || !this.softvoiceRunningSpec) return;
      let next: SoftvoiceStartSpec;
      try {
        next = this.softvoiceSpecFor(this.softvoiceVoiceKey());
      } catch {
        return;
      }
      const desiredNow = softvoiceSpecFingerprint(next);
      if (desiredNow === softvoiceSpecFingerprint(this.softvoiceRunningSpec) || desiredNow === this.softvoiceFailedSpec) return;
      if (softvoiceCanHotSwitch(this.softvoiceRunningSpec, next)) {
        this.log.info('SoftVoice 参考变化，热切换（不重启 worker）', { reason: 'config-change' });
        void this.hotSwitchSoftvoiceSpec(next, { reason: 'config-change' }).catch((err) => {
          this.softvoiceLastSwitchError = err instanceof Error ? err.message : String(err);
        });
        return;
      }
      this.log.info('SoftVoice 配置指纹变化，重载 worker', { reason: 'config-change' });
      void this.applySoftvoiceSpec(next, { reason: 'config-change' }).catch((err) => {
        this.softvoiceLastSwitchError = err instanceof Error ? err.message : String(err);
      });
    }, 500);
    this.softvoiceReconcileTimer.unref?.();
  }

  /** 上次这张卡成功用过的 MIOpen 搜索模式；没记录或换了卡都按 fast。 */
  private readMiopenMode(): MiopenFindMode {
    const gfx = this.amd.kind === 'supported' ? this.amd.gpu.gfx : null;
    try {
      return savedMiopenMode(readFileSync(join(this.opts.dataDir, MIOPEN_MODE_FILE), 'utf8'), gfx);
    } catch {
      return 'fast';
    }
  }

  /** 记住 HYBRID，下次启动不再先失败一次；写不了只记日志。 */
  private rememberMiopenMode(mode: MiopenFindMode): void {
    const gfx = this.amd.kind === 'supported' ? this.amd.gpu.gfx : null;
    try {
      mkdirSync(this.opts.dataDir, { recursive: true });
      writeFileSync(join(this.opts.dataDir, MIOPEN_MODE_FILE), JSON.stringify({ gfx, mode, at: nowIso(this.opts.timezone) }, null, 2));
    } catch (err) {
      this.log.warn('记不住 ROCm MIOpen 搜索模式', { err: String(err), mode, gfx });
    }
  }

  private async warmUp(): Promise<string | null> {
    // 云端没有本机服务要预热；不启用时也不该走到这里。
    if (this.engine() === 'cloud' || this.engine() === 'none') { this.warmed = true; return null; }
    if (this.softvoiceActive()) {
      // SoftVoice 的 worker 在 health ready 前已经完成模型加载与参考特征准备；
      // 不发送用户句污染统计；仅等待就绪后把 warmed 置 true。
      const st = this.softvoice.state();
      if (st.phase !== 'ready' || !st.url) return null;
      this.warmed = true;
      if (this.url()) this.announce(true);
      return null;
    }
    const st = this.gsvActive() ? this.gsv.state() : this.server.state();
    const voice = this.baseVoice();
    if (st.phase !== 'ready' || !st.url) return null;
    if (!voice) { this.warmed = true; return null; }
    this.warming = true;
    let failure: string | null = null;
    try {
      const lang = (SOFTVOICE_ONLY_LANGS as readonly string[]).includes(this.cfg.textLang) ? 'auto' : this.cfg.textLang;
      const refs = this.warmRefs(voice);
      for (const [i, ref] of refs.entries()) {
        try {
          for await (const _ of this.synthStream(st.url, this.request(WARMUP_TEXT[lang], ref, lang))) { /* 只为加载，丢掉音频 */ }
        } catch (err) {
          const message = String(err);
          failure ??= message;
          this.log.warn('GPT-SoVITS 预热失败', {
            err: message, backend: this.localBackend(), ref: i === refs.length - 1 ? 'base' : 'emotion',
          });
        }
      }
    } finally {
      this.warming = false;
      this.warmed = true;
    }
    if (this.url()) this.announce(true);
    return failure;
  }

  /**
   * 预热用的参考：gsv.cpp 有全局 8 槽参考缓存，先把当前音色的情绪工作集热一遍，
   * 最后再热基础参考（LRU 顺序，保证常用参考不被刚热的情绪挤掉）。
   */
  private warmRefs(voice: VoiceRef): Array<{ audio: string; text: string }> {
    const base = { audio: voice.audio, text: voice.text };
    if (!this.gsvActive() || !voice.preset) return [base];
    const emotions = this.emotionRefs(voice.preset)
      .filter((e) => existsSync(e.audio) && !referenceIssue(e.audio))
      .slice(0, MAX_EMOTIONS_PER_VOICE)
      .map((e) => ({ audio: e.audio, text: e.text }));
    return emotions.length ? [...emotions, base] : [base];
  }

  /** 切音色后延迟预热：避开正在播的句子，失败静默。 */
  private scheduleEmotionWarm(): void {
    if (!this.gsvActive()) return;
    clearTimeout(this.emotionWarmTimer);
    this.emotionWarmTimer = setTimeout(() => {
      this.emotionWarmTimer = undefined;
      void this.warmEmotions();
    }, 1500);
    this.emotionWarmTimer.unref?.();
  }

  private async warmEmotions(): Promise<void> {
    if (!this.gsvActive() || this.warming || this.stopped) return;
    const st = this.gsv.state();
    if (st.phase !== 'ready' || !st.url) return;
    const voice = this.baseVoice();
    if (!voice?.preset) return;
    const refs = this.warmRefs(voice);
    if (refs.length < 2) return;
    this.warming = true;
    try {
      const lang = (SOFTVOICE_ONLY_LANGS as readonly string[]).includes(this.cfg.textLang) ? 'auto' : this.cfg.textLang;
      for (const ref of refs) {
        try {
          for await (const _ of this.synthStream(st.url, this.request(WARMUP_TEXT[lang], ref, lang))) { /* 丢掉音频 */ }
        } catch { /* 预热失败不影响正常合成 */ }
      }
    } finally {
      this.warming = false;
      this.warmed = true;
    }
  }

  private async restartServer(): Promise<void> {
    this.hush();
    this.sleeping = false; this.sleepReason = null;
    await Promise.all([this.server.stop(), this.gsv.stop(), this.softvoice.stop()]);
    if (this.canStart()) await this.startServer();
  }

  /** 先装运行时，再装权重；替换运行时前停服，装好后恢复。 */
  private async install(): Promise<void> {
    if (this.engine() === 'none') return;
    if (this.gsvActive() || this.softvoiceActive()) return;
    if (this.backend().kind !== 'managed') return;
    const wasRunning = this.server.state().phase !== 'stopped';
    try {
      await this.runtime.install();
      if (this.runtime.status().phase !== 'ready') return;
      await this.weights.install();
      if (this.weights.status().phase !== 'ready') return;
    } finally {
      // beforeReplace 里可能已经置 true；失败时也要解除，避免服务永远起不来。
      this.maintaining = false;
    }
    if (wasRunning) await this.restartServer();
  }

  private saveVoice(name: string, base64: string, text: string): void {
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > VOICE_MAX_BYTES) throw new Error(`参考音频超过 ${VOICE_MAX_BYTES / 1048576} MB`);
    if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') throw new Error('参考音频要是 WAV 文件');
    const dir = join(this.opts.dataDir, 'voices');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${basename(name, extname(name)).replace(/[^\w一-鿿-]+/g, '_') || 'voice'}.wav`);
    writeFileSync(file, bytes);
    this.opts.persist({ voice: { audio: file, text: text.trim() } });
  }

  /**
   * 添加自定义音色：名称、参考音频、台本必填；权重可选但必须成对。
   * 校验不过直接抛错（面板把原因显示出来），通过才写文件与配置，并立刻选用它。
   */
  private addCustomVoice(args: unknown[]): PanelState {
    const [name, audioName, audioB64, text, gpt, sovits] = args.map((a) => String(a ?? ''));
    const bytes = Buffer.from(audioB64, 'base64');
    if (bytes.length > VOICE_MAX_BYTES) throw new Error(`参考音频超过 ${VOICE_MAX_BYTES / 1048576} MB`);
    if (bytes.length && (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE')) {
      throw new Error('参考音频要是 WAV 文件。');
    }
    const tmp = join(this.opts.dataDir, 'voices', `~probe-${process.pid}.wav`);
    mkdirSync(join(this.opts.dataDir, 'voices'), { recursive: true });
    if (bytes.length) writeFileSync(tmp, bytes);
    try {
      const seconds = bytes.length ? readSeconds(tmp) : null;
      const problems = validateCustomVoice({ name, text, gpt, sovits, seconds });
      if (!bytes.length) problems.unshift('请选择参考音频文件（3–10 秒的 WAV）。');
      if (problems.length) throw new Error(problems.join(' '));
      const weights = { gpt: gpt.trim(), sovits: sovits.trim() };
      if (weights.gpt) {
        // 填了就校验文件与版本头；和当前推理档不一致也允许保存，换这个音色时会自动对齐。
        const result = checkWeights(weights);
        if (result.problem || !result.weights) throw new Error(`权重用不上：${result.problem}`);
      }
      const id = newCustomVoiceId();
      const file = join(this.opts.dataDir, 'voices', `${id}.wav`);
      writeFileSync(file, bytes);
      const voice: CustomVoice = { id, name: name.trim(), audio: file, text: text.trim(), weights: weights.gpt ? weights : emptyWeights() };
      this.opts.persist({ voices: [...(this.cfg.voices ?? []), voice], voice: { preset: id, audio: file, text: voice.text, emotion: '' } });
      this.log.info('已添加自定义音色', { id, name: voice.name, withWeights: !!weights.gpt });
      const align = this.alignModel(voice.weights);
      return { ...this.panelState(), notice: this.alignNotice(align, null) };
    } finally {
      if (bytes.length) rmSync(tmp, { force: true });
    }
  }

  /**
   * 编辑已有音色：名称、台本、权重可以直接改，参考音频不选就保留原来的;
   * 原本没有参考音频（从下拉新建的未命名音色）时必须补上。
   */
  private updateCustomVoice(args: unknown[]): PanelState {
    const [id, name, audioB64, text, gpt, sovits] = args.map((a) => String(a ?? ''));
    const voices = this.cfg.voices ?? [];
    const target = voices.find((v) => v.id === id);
    if (!target) throw new Error('找不到这个自定义音色。');
    const bytes = Buffer.from(audioB64, 'base64');
    if (bytes.length > VOICE_MAX_BYTES) throw new Error(`参考音频超过 ${VOICE_MAX_BYTES / 1048576} MB`);
    if (bytes.length && (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE')) {
      throw new Error('参考音频要是 WAV 文件。');
    }
    const probe = join(this.opts.dataDir, 'voices', `~probe-${process.pid}.wav`);
    mkdirSync(join(this.opts.dataDir, 'voices'), { recursive: true });
    if (bytes.length) writeFileSync(probe, bytes);
    try {
      const seconds = bytes.length ? readSeconds(probe) : target.audio ? readSeconds(target.audio) : null;
      const problems = validateCustomVoice({ name: name || target.name, text, gpt, sovits, seconds });
      if (!bytes.length && !target.audio) problems.unshift('请选择参考音频文件（3–10 秒的 WAV）。');
      if (problems.length) throw new Error(problems.join(' '));
      const weights = { gpt: gpt.trim(), sovits: sovits.trim() };
      let weightVersion: ModelVersion | null = null;
      if (weights.gpt) {
        // 只校验文件与版本头；版本和当前推理档不一致也不再拦保存。
        const result = checkWeights(weights);
        if (result.problem || !result.weights) throw new Error(`权重用不上：${result.problem}`);
        weightVersion = result.version ?? null;
      }
      const audio = bytes.length ? (writeFileSync(join(this.opts.dataDir, 'voices', `${id}.wav`), bytes), join(this.opts.dataDir, 'voices', `${id}.wav`)) : target.audio;
      const updated: CustomVoice = { id, name: (name || target.name).trim(), audio, text: text.trim(), weights: weights.gpt ? weights : emptyWeights() };
      const next = voices.map((v) => (v.id === id ? updated : v));
      const selected = this.cfg.voice.preset === id;
      this.opts.persist({
        voices: next,
        ...(selected ? { voice: { preset: id, audio: updated.audio, text: updated.text } } : {}),
      });
      this.pruneOwnWeightCopies(target.weights);
      this.log.info('已更新自定义音色', { id, name: updated.name, newAudio: !!bytes.length, withWeights: !!weights.gpt });
      // 正在用的音色：保存即按新权重的版本对齐推理模型；否则只提示版本差距，不动全局设置。
      const align = selected ? this.alignModel(updated.weights) : null;
      return { ...this.panelState(), notice: this.alignNotice(align, selected ? null : weightVersion) };
    } finally {
      if (bytes.length) rmSync(probe, { force: true });
    }
  }

  private removeCustomVoice(id: string): void {
    const voices = this.cfg.voices ?? [];
    const target = voices.find((v) => v.id === id);
    if (!target) return;
    const owned = emotionsOf(this.cfg.emotions ?? [], id);
    const selected = this.cfg.voice.preset === id;
    this.opts.persist({
      voices: voices.filter((v) => v.id !== id),
      emotions: (this.cfg.emotions ?? []).filter((e) => e.voice !== id),
      ...(selected ? { voice: { preset: DEFAULT_PRESET, audio: '', text: '', emotion: '' } } : {}),
    });
    for (const e of owned) rmSync(e.audio, { force: true });
    if (target.audio) rmSync(target.audio, { force: true });
    this.pruneOwnWeightCopies(target.weights);
  }

  /**
   * 权重分片上传：浏览器拖拽只拿得到字节、拿不到路径，所以分片传到插件数据目录。
   * begin → 多次 chunk → end，end 返回可直接填进权重框的绝对路径。
   */
  private weightUploadBegin(name: string): { id: string } {
    const raw = basename(name);
    const ext = extname(raw).toLowerCase();
    if (ext !== '.ckpt' && ext !== '.pth') throw new Error('只支持 .ckpt / .pth 权重文件。');
    const stem = basename(raw, extname(raw)).replace(/[^\w.\-()（）一-鿿 ]+/g, '_').replace(/\s+/g, ' ').trim() || 'weight';
    const dir = join(this.opts.dataDir, 'weights');
    mkdirSync(dir, { recursive: true });
    // 尽量保留原文件名；同名文件已在（可能被别的音色引用）时加 -2、-3 后缀，避免覆盖。
    let file = join(dir, `${stem}${ext}`);
    for (let n = 2; existsSync(file); n++) file = join(dir, `${stem}-${n}${ext}`);
    const id = `wu-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    writeFileSync(file, Buffer.alloc(0));
    this.weightUploads.set(id, { file, bytes: 0 });
    return { id };
  }

  private weightUploadChunk(id: string, base64: string): { bytes: number } {
    const upload = this.weightUploads.get(id);
    if (!upload) throw new Error('上传会话已失效，请重新拖入文件。');
    const bytes = Buffer.from(base64, 'base64');
    if (!bytes.length) return { bytes: upload.bytes };
    if (bytes.length > 16 * 1024 * 1024) throw new Error('单个上传分片过大。');
    if (upload.bytes + bytes.length > 512 * 1024 * 1024) throw new Error('权重文件超过 512 MB。');
    appendFileSync(upload.file, bytes);
    upload.bytes += bytes.length;
    return { bytes: upload.bytes };
  }

  private weightUploadEnd(id: string): { path: string } {
    const upload = this.weightUploads.get(id);
    if (!upload) throw new Error('上传会话已失效，请重新拖入文件。');
    this.weightUploads.delete(id);
    return { path: upload.file };
  }

  private weightUploadAbort(id: string): void {
    const upload = this.weightUploads.get(id);
    if (!upload) return;
    this.weightUploads.delete(id);
    rmSync(upload.file, { force: true });
  }

  /**
   * 清掉某个音色不再使用的自备权重副本：只删 `<数据目录>/weights` 下的文件，
   * 且全局权重或其它音色还在引用的一律保留。
   */
  private pruneOwnWeightCopies(weights: { gpt: string; sovits: string }): void {
    const dir = join(this.opts.dataDir, 'weights').toLowerCase();
    const referenced = new Set<string>();
    for (const path of [this.cfg.weights.gpt, this.cfg.weights.sovits]) if (path) referenced.add(path);
    for (const voice of this.cfg.voices ?? []) {
      if (voice.weights.gpt) referenced.add(voice.weights.gpt);
      if (voice.weights.sovits) referenced.add(voice.weights.sovits);
    }
    for (const path of [weights.gpt, weights.sovits]) {
      if (!path || referenced.has(path)) continue;
      if (dirname(path).toLowerCase() !== dir) continue;
      rmSync(path, { force: true });
    }
  }

  private softvoiceEmotionBytes(audioB64: string): { bytes: Buffer; duration: number } {
    const raw = Buffer.from(audioB64, 'base64');
    if (!raw.length) throw new Error('请选择情绪参考音频文件（3–10 秒 WAV）。');
    let bytes: Buffer;
    let duration = 0;
    try {
      bytes = normalizeSoftvoiceRefWav(raw);
      duration = validateSoftvoiceWav(bytes).duration;
    } catch (err) {
      throw new Error(`情绪参考音频格式不符：${err instanceof Error ? err.message : String(err)}`);
    }
    if (duration < 3 || duration > 10) throw new Error(`情绪参考音频是 ${duration.toFixed(1)} 秒，需要 3–10 秒。`);
    return { bytes, duration };
  }

  private validateSoftvoiceEmotionFields(voiceKey: string, name: string, text: string, seconds: number, id?: string): void {
    const existing = emotionsOf(this.cfg.emotions ?? [], voiceKey).filter((e) => e.id !== id);
    const nm = name.trim();
    if (!nm) throw new Error('请填写情绪名称。');
    if ([...nm].length > 12) throw new Error('情绪名称最多 12 个字。');
    if (existing.some((e) => e.name.trim().toLowerCase() === nm.toLowerCase())) {
      throw new Error(`这个音色已经有叫「${nm}」的情绪了。`);
    }
    if (!text.trim()) throw new Error('请填写参考音频的台本（要和音频里说的话逐字一致）。');
    if (!Number.isFinite(seconds) || seconds < 3 || seconds > 10) {
      throw new Error(`情绪参考音频是 ${Number.isFinite(seconds) ? seconds.toFixed(1) : '?'} 秒，需要 3–10 秒。`);
    }
  }

  /** 情绪：GPT 自定义音色与 SoftVoice 音色（内置/预设/自建包）都可编辑；GPT 预设只读。 */
  private addEmotion(args: unknown[]): PanelState {
    const [voiceId, name, audioB64, text] = args.map((a) => String(a ?? ''));
    if (this.isSoftvoiceVoiceKey(voiceId)) {
      if (this.softvoiceReport()?.speechOnly) throw new Error('便携运行时不支持情绪参考；请改用完整运行时');
      const existing = emotionsOf(this.cfg.emotions ?? [], voiceId);
      if (existing.length >= MAX_EMOTIONS_PER_VOICE) throw new Error(`每个音色最多 ${MAX_EMOTIONS_PER_VOICE} 条情绪。`);
      const { bytes, duration } = this.softvoiceEmotionBytes(audioB64);
      this.validateSoftvoiceEmotionFields(voiceId, name, text, duration);
      const dir = join(this.opts.dataDir, 'softvoice', 'emotions');
      mkdirSync(dir, { recursive: true });
      const id = newEmotionId();
      const file = join(dir, `${id}.wav`);
      writeFileSync(file, bytes);
      const emotion: VoiceEmotion = { id, voice: voiceId, name: name.trim(), audio: file, text: text.trim() };
      this.opts.persist({ emotions: [...(this.cfg.emotions ?? []), emotion] });
      this.writeSoftvoiceEmotionManifest(voiceId);
      this.warnedEmotions.clear();
      this.log.info('已添加 SoftVoice 情绪', { id, voice: voiceId, name: emotion.name });
      return this.panelState();
    }
    const target = selectedCustomVoice(this.cfg.voices ?? [], voiceId);
    if (!target) throw new Error('预设音色不能编辑情绪。');
    const existing = emotionsOf(this.cfg.emotions ?? [], voiceId);
    if (existing.length >= MAX_EMOTIONS_PER_VOICE) {
      throw new Error(`每个音色最多 ${MAX_EMOTIONS_PER_VOICE} 条情绪（gsv.cpp 的参考缓存是全局 8 槽）。`);
    }
    const bytes = Buffer.from(audioB64, 'base64');
    if (!bytes.length) throw new Error('请选择参考音频文件（3–10 秒的 WAV）。');
    if (bytes.length > VOICE_MAX_BYTES) throw new Error(`参考音频超过 ${VOICE_MAX_BYTES / 1048576} MB`);
    if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('参考音频要是 WAV 文件。');
    }
    const dir = join(this.opts.dataDir, 'voices');
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `~probe-${process.pid}.wav`);
    writeFileSync(probe, bytes);
    try {
      const seconds = readSeconds(probe);
      const problems = validateEmotion({ name, text, seconds, existing });
      if (problems.length) throw new Error(problems.join(' '));
      const id = newEmotionId();
      const file = join(dir, `${id}.wav`);
      writeFileSync(file, bytes);
      const emotion: VoiceEmotion = { id, voice: voiceId, name: name.trim(), audio: file, text: text.trim() };
      this.opts.persist({ emotions: [...(this.cfg.emotions ?? []), emotion] });
      this.warnedEmotions.clear();
      this.log.info('已添加情绪', { id, voice: voiceId, name: emotion.name });
      return this.panelState();
    } finally {
      rmSync(probe, { force: true });
    }
  }

  private updateEmotion(args: unknown[]): PanelState {
    const [id, name, audioB64, text] = args.map((a) => String(a ?? ''));
    const list = this.cfg.emotions ?? [];
    const target = list.find((e) => e.id === id);
    if (!target) throw new Error('找不到这个情绪。');
    if (this.isSoftvoiceVoiceKey(target.voice)) {
      if (this.softvoiceReport()?.speechOnly) throw new Error('便携运行时不支持情绪参考；请改用完整运行时');
      let bytes: Buffer | null = null;
      let duration = readSeconds(target.audio) ?? NaN;
      if (audioB64) {
        const parsed = this.softvoiceEmotionBytes(audioB64);
        bytes = parsed.bytes;
        duration = parsed.duration;
      }
      this.validateSoftvoiceEmotionFields(target.voice, name, text, duration, id);
      let audio = target.audio;
      if (bytes) {
        const dir = join(this.opts.dataDir, 'softvoice', 'emotions');
        mkdirSync(dir, { recursive: true });
        audio = join(dir, `${id}.wav`);
        writeFileSync(audio, bytes);
        rmSync(emotionFeatureCache(target.audio), { force: true });
      }
      const updated: VoiceEmotion = { ...target, name: name.trim(), audio, text: text.trim() };
      this.opts.persist({ emotions: list.map((e) => (e.id === id ? updated : e)) });
      this.writeSoftvoiceEmotionManifest(target.voice);
      this.warnedEmotions.clear();
      this.log.info('已更新 SoftVoice 情绪', { id, newAudio: !!bytes });
      return this.panelState();
    }
    if (!selectedCustomVoice(this.cfg.voices ?? [], target.voice)) throw new Error('这个情绪所属的音色已经被删除了。');
    const bytes = Buffer.from(audioB64, 'base64');
    if (bytes.length > VOICE_MAX_BYTES) throw new Error(`参考音频超过 ${VOICE_MAX_BYTES / 1048576} MB`);
    if (bytes.length && (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE')) {
      throw new Error('参考音频要是 WAV 文件。');
    }
    const dir = join(this.opts.dataDir, 'voices');
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `~probe-${process.pid}.wav`);
    if (bytes.length) writeFileSync(probe, bytes);
    try {
      const seconds = bytes.length ? readSeconds(probe) : readSeconds(target.audio);
      const problems = validateEmotion({
        name, text, seconds, id, existing: emotionsOf(list, target.voice).filter((e) => e.id !== id),
      });
      if (problems.length) throw new Error(problems.join(' '));
      const audio = bytes.length ? (() => { const file = join(dir, `${id}.wav`); writeFileSync(file, bytes); return file; })() : target.audio;
      const updated: VoiceEmotion = { ...target, name: name.trim(), audio, text: text.trim() };
      this.opts.persist({ emotions: list.map((e) => (e.id === id ? updated : e)) });
      this.warnedEmotions.clear();
      this.log.info('已更新情绪', { id, newAudio: !!bytes.length });
      return this.panelState();
    } finally {
      if (bytes.length) rmSync(probe, { force: true });
    }
  }

  private removeEmotion(id: string): void {
    const list = this.cfg.emotions ?? [];
    const target = list.find((e) => e.id === id);
    if (!target) return;
    if (this.isSoftvoiceVoiceKey(target.voice)) {
      this.opts.persist({
        emotions: list.filter((e) => e.id !== id),
        ...(this.cfg.voice.emotion === id ? { voice: { emotion: '' } } : {}),
      });
      rmSync(target.audio, { force: true });
      rmSync(emotionFeatureCache(target.audio), { force: true });
      this.writeSoftvoiceEmotionManifest(target.voice);
      this.warnedEmotions.clear();
      return;
    }
    this.opts.persist({
      emotions: list.filter((e) => e.id !== id),
      ...(this.cfg.voice.emotion === id ? { voice: { emotion: '' } } : {}),
    });
    rmSync(target.audio, { force: true });
    this.warnedEmotions.clear();
  }

  /** 手动选一个情绪（空字符串 = 用基础参考）；自动开关打开时拒绝，避免两套选择打架。 */
  private useEmotion(id: string): PanelState {
    if (this.cfg.emotionAuto) throw new Error('先关闭「模型自主判断情绪」，再手动选择情绪。');
    if (this.softvoiceActive()) {
      if (!id.trim()) {
        this.opts.persist({ voice: { emotion: '' } });
        return this.panelState();
      }
      const found = this.softvoiceEmotionFor(id);
      if (!found) throw new Error('找不到这个 SoftVoice 情绪（或它的参考音频不可用）。');
      this.opts.persist({ voice: { emotion: found.id } });
      return this.panelState();
    }
    if (!id.trim()) {
      this.opts.persist({ voice: { emotion: '' } });
      return this.panelState();
    }
    const voiceId = this.currentVoiceId();
    if (!voiceId) throw new Error('当前没有可用的音色。');
    const found = this.emotionFor(voiceId, id);
    if (!found) throw new Error('找不到这个情绪（或它的参考音频不可用）。');
    this.opts.persist({ voice: { emotion: found.id } });
    return this.panelState();
  }

  /** 试听：不改变选中态，直接把这一条情绪交给这一句。 */
  private async previewEmotion(args: unknown[]): Promise<ToolOutcome> {
    const [id, text] = args.map((a) => String(a ?? ''));
    if (this.softvoiceActive()) {
      const found = this.softvoiceEmotionFor(id);
      if (!found) throw new Error('找不到这个 SoftVoice 情绪（或它的参考音频不可用）。');
      return this.speak(text.trim() || '你好。', false, false, found.id, true);
    }
    const voiceId = this.currentVoiceId();
    if (!voiceId) throw new Error('当前没有可用的音色。');
    const found = this.emotionFor(voiceId, id);
    if (!found) throw new Error('找不到这个情绪（或它的参考音频不可用）。');
    return this.speak(text.trim() || '你好。', false, false, undefined, false, { audio: found.audio, text: found.text });
  }

  private setEmotionAuto(on: boolean): PanelState {
    this.opts.persist({ emotionAuto: on });
    this.syncEmotionContext();
    this.syncPrefix();
    return this.panelState();
  }
  // ---------------------------------------------------------------- WebUI

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const t = panelText(language);
    this.uiLanguage = language;
    const groups = configGroups(language);
    /** 配置分类页：标题/说明直接取配置组的 schema，字段读写走框架配置面。 */
    const cfgPanel = (id: string, group: string, methods: string[] = ['config']) => {
      const schema = (groups.find((g) => g.id === group)?.schema ?? {}) as { title?: string; description?: string };
      return { id, title: schema.title ?? id, description: schema.description ?? '', getMethods: methods };
    };
    // 侧边栏那颗灯跟着当前真正在跑的后端走：gsv 模式下 PyTorch 服务是停的，
    // 读 this.server 会一直显示灰灯。
    const st = this.softvoiceActive() ? this.softvoice.state() : this.gsvActive() ? this.gsv.state() : this.server.state();
    const remote = !this.softvoiceActive() && !this.gsvActive() && this.backend().kind === 'remote';
    // 启动兜底：本地模式下推理模型与音色权重版本不一致时，灯泡提示直接说出来。
    const bad = this.engineSelected() === 'cloud' || this.engineSelected() === 'none' || this.softvoiceActive() || this.gsvActive() ? null : this.modelMismatch();
    const none = this.engine() === 'none';
    const lamp: WorldLamp = remote
      ? { label: t.lamp, state: 'online', hint: t.remote }
      : {
        label: t.lamp,
        state: st.phase === 'ready' && this.warmed ? 'online' : st.phase === 'starting' || this.warming ? 'loading' : st.phase === 'error' ? 'error' : 'offline',
        hint: none ? t.engineDisabled : bad ? t.modelMismatchHint : this.sleeping ? (this.sleepReason === 'low-memory' ? t.asleepLowMemory : t.asleep) : st.detail ?? undefined,
      };
    return {
      label: t.label,
      lamps: [lamp],
      panels: [
        { id: 'voice', title: t.panel, description: t.panelHint, getMethods: ['state'] },
        cfgPanel('cfg-output', `world:${GPT_SOVITS_ID}:output`),
        cfgPanel('cfg-link', `world:${GPT_SOVITS_ID}:link`, ['config', 'qqGuide', 'writeQqVoice', 'httpApiState']),
        cfgPanel('cfg-service', `world:${GPT_SOVITS_ID}:service`),
        { id: 'voices', title: t.voicesPanel, description: t.voicesPanelHint, getMethods: ['state'] },
        { id: 'train', title: t.trainPanel, description: t.trainPanelHint, getMethods: ['trainerState'] },
      ],
      invoke: (panel, method, args) => this.invoke(panel, method, args),
      promptDocs: [{
        key: `worlds.${GPT_SOVITS_ID}.envPrompt`,
        title: `${t.label} · ${language === 'zh' || language === 'zh-Hant' ? '环境提示词' : 'environment prompt'}`,
        description: language === 'zh' || language === 'zh-Hant' ? '要求 bot 每次 pet_say 前先调用 sovits_speak 的那一段。' : 'The passage asking the bot to call sovits_speak before each pet_say.',
        path: ENV_PROMPT_TEMPLATE,
        role: 'envPrompt',
        vars: [
          { name: 'sovits.prompt', description: language === 'zh' || language === 'zh-Hant' ? '已按当前「提示词语言」渲染好的环境提示词正文（内置模板为 ENV_PROMPT.md / ENV_PROMPT.en.md）；通常无需手动设置。' : 'The environment prompt body already rendered for the configured prompt language (built-in templates: ENV_PROMPT.md / ENV_PROMPT.en.md); normally no need to set it manually.' },
          { name: 'sovits.state', description: language === 'zh' || language === 'zh-Hant' ? '语音此刻的状态。' : 'The voice state at this moment.' },
          { name: 'sovits.share', description: language === 'zh' || language === 'zh-Hant' ? '开着「交给其他插件」时告诉 bot 怎么把同一句发出去；没开时为空。' : 'How to hand the same line to another plugin while the attachment mode is on; empty when it is off.' },
          { name: 'sovits.emotions', description: language === 'zh' || language === 'zh-Hant' ? '开着「模型自主判断情绪」且当前音色有情绪时，列出可选情绪与选择规则；否则为空。' : 'Lists the available emotions and the choosing rule while model-chosen emotions are on with a voice that has them; empty otherwise.' },
          { name: 'sovits.languageStatus', description: language === 'zh' || language === 'zh-Hant' ? '当前引擎实际支持的语音语言、当前目标语言与翻译模型是否就绪/失败回退说明。' : 'Speech languages supported by the active engine, the current target language, and whether translation is ready or falls back.' },
          { name: 'sovits.channel', description: language === 'zh' || language === 'zh-Hant' ? '开着「其他渠道的语音交给对方插件」时提醒 bot 那些渠道不要自己念；没开时为空。' : 'Reminds the bot not to speak for channels whose plugin handles voice itself; empty when that option is off.' },
          { name: 'sovits.qqbot', description: language === 'zh' || language === 'zh-Hant' ? '开着「QQ 机器人语音条」时规定 qqbot_send_message 先静音合成再传音频句柄；没开时为空。' : 'How to send a QQ voice bar through qqbot_send_message (silent synthesis, then the audio handle) while QQ Bot voice is on; empty when it is off.' },
        ],
      }],
    };
  }

  /** 配置分类页的数据面：返回某组字段与当前值；写回由框架 `ctx.setConfig` 处理。 */
  private configSchema(groupId: string, keyPrefix: string, topOnly: boolean): unknown {
    const language = this.uiLanguage;
    const group = configGroups(language).find((g) => g.id === groupId);
    if (!group?.schema) return { error: `unknown group ${groupId}` };
    const props = (group.schema as { properties?: Record<string, any> }).properties ?? {};
    const valuePrefix = `worlds.${GPT_SOVITS_ID}.`;
    const langScope: TextLanguageScope = this.softvoiceActive() ? 'softvoice' : 'base';
    const optionsFor = (key: string, kind: unknown): Array<{ value: string; label: string }> | undefined => {
      if (kind === SOFTVOICE_DEVICE_OPTIONS) return this.softvoiceDeviceOptions(language);
      if (kind === GSV_DEVICE_OPTIONS) return this.gsvDeviceOptions(language);
      if (kind === TORCH_DEVICE_OPTIONS) return this.torchDeviceOptions(language);
      return panelOptionsFor(kind, language, langScope);
    };
    const resolve = (key: string): unknown => {
      if (!key.startsWith(valuePrefix)) return undefined;
      let cur: any = this.cfg;
      for (const part of key.slice(valuePrefix.length).split('.')) {
        if (cur == null) return undefined;
        cur = cur[part];
      }
      return cur;
    };
    const out: Array<Record<string, unknown>> = [];
    const values: Record<string, unknown> = {};
    for (const [key, def] of Object.entries(props) as Array<[string, any]>) {
      if (keyPrefix && !key.startsWith(keyPrefix)) continue;
      if (topOnly && key.slice(valuePrefix.length).split('.').length !== 1) continue;
      out.push({
        key,
        type: def.type || 'string',
        title: def.title || key.split('.').pop(),
        description: def.description,
        options: optionsFor(key, def['x-options']),
        path: def['x-path'],
        minimum: def.minimum,
        maximum: def.maximum,
        multipleOf: def.multipleOf,
        xHot: def['x-hot'] === true,
      });
      // 手填时代存过 `V2 Pro Plus` 这类显示名：面板按归一后的 key 显示，下拉才能选中。
      const current = resolve(key);
      values[key] = key.endsWith('.voiceModel') ? normalizeVoiceModel(current) : current;
    }
    return { groupId, title: (group.schema as any).title, description: (group.schema as any).description, properties: out, values };
  }

  /** 联动页「检测」：看本机 RVC 插件此刻的健康状态。 */
  private rvcProbe(): Promise<RvcProbe> {
    return this.rvc.probe();
  }

  /** 联动页「试听」：用当前音色合成一句，再过一遍 RVC，回 WAV 给浏览器播放。 */
  private async rvcTest(said: string): Promise<unknown> {
    const zh = this.uiLanguage === 'zh' || this.uiLanguage === 'zh-Hant';
    const text = said.trim() || (zh ? '你好，这是变声试听。' : 'Hello, this is the converted voice.');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120_000);
    timer.unref();
    try {
      const { wav } = await this.synthesizeForApi({ text }, ctrl.signal);
      const out = await this.rvc.convert(wav);
      return { $binary: { mime: 'audio/wav', base64: out.toString('base64') } };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 联动页「保存参数」：只把端点 / 超时 / 变调 / 索引率写进配置，不动启用状态（启用/停用由复选框即时保存）。 */
  private rvcWrite(asked: unknown): unknown {
    const o = (asked && typeof asked === 'object' ? asked : {}) as Record<string, unknown>;
    const num = (v: unknown, fallback: number, min: number, max: number): number => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    const cur = this.rvc.config();
    const endpoint = typeof o.endpoint === 'string' && o.endpoint.trim() ? o.endpoint.trim().replace(/\/+$/, '') : cur.endpoint;
    const rvc = {
      enabled: cur.enabled,
      endpoint,
      token: typeof o.token === 'string' ? o.token.trim() : cur.token,
      timeoutMs: Math.round(num(o.timeoutMs, cur.timeoutMs, RVC_TIMEOUT_MIN, RVC_TIMEOUT_MAX)),
      pitch: Math.round(num(o.pitch, cur.pitch, -24, 24)),
      indexRate: num(o.indexRate, cur.indexRate, RVC_INDEX_MIN, RVC_INDEX_MAX),
      protect: num(o.protect, cur.protect, RVC_PROTECT_MIN, RVC_PROTECT_MAX),
    };
    this.opts.persist({ rvc });
    return { ok: true, rvc };
  }

  /** QQ 语音对接：给面板生成要填的值，并读出 QQ 插件当前配置做对照。 */
  private async qqGuide(): Promise<unknown> {
    const zh = this.uiLanguage === 'zh' || this.uiLanguage === 'zh-Hant';
    const port = this.cfg.httpPort || 9880;
    const presetId = this.cfg.voice.preset || DEFAULT_PRESET;
    // 自定义音色优先用面板里填的名字（接口按 id 或名字都能认）；重名时退回 id，免得指向别的音色。
    const custom = selectedCustomVoice(this.cfg.voices ?? [], presetId);
    const customName = (custom?.name ?? '').trim();
    const uniqueName = customName && (this.cfg.voices ?? []).filter((v) => v.name.trim().toLowerCase() === customName.toLowerCase()).length === 1;
    const voice = (uniqueName ? customName : '') || presetId;
    // 旧 QQ 插件（qq-final）的参数是静态的，只能固定一种情绪：把面板里手动选的情绪
    // 拼成它的「TTS 额外参数」。自动判断模式下手动值不生效，这里就留空。
    const manual = (this.cfg.voice.emotion ?? '').trim();
    const voiceId = this.currentVoiceId();
    const emotionName = manual && voiceId ? this.emotionFor(voiceId, manual)?.name ?? '' : '';
    let path = join(this.opts.botDir, 'config.json');
    let current: { enabled: boolean; provider: string; tts: boolean; voiceBaseUrl: string; voiceVoice: string } | null = null;
    let installed = false;
    if (this.hasCoreApi()) {
      path = 'Core API';
      try {
        const groups = await this.coreConfigGroups();
        const entry = groups ? this.findQqVoiceGroup(groups) : null;
        if (entry) {
          const v = entry.values ?? {};
          installed = true;
          path = `Core API (${entry.group.id})`;
          current = {
            enabled: v['worlds.qqbot.voice.enabled'] === true,
            provider: String(v['worlds.qqbot.voice.provider'] ?? ''),
            tts: v['worlds.qqbot.voice.tts'] === true,
            voiceBaseUrl: String(v['worlds.qqbot.voice.voiceBaseUrl'] ?? ''),
            voiceVoice: String(v['worlds.qqbot.voice.voiceVoice'] ?? ''),
          };
        }
      } catch (err) {
        this.log.warn('从 Core 配置接口读取 QQ 语音配置失败', { err: err instanceof Error ? err.message : String(err) });
      }
    } else {
      let qq: any = null;
      try { qq = JSON.parse(readFileSync(path, 'utf8'))?.worlds?.qqbot ?? null; } catch { /* 没装或读不到就按未安装处理 */ }
      installed = !!qq;
      current = qq?.voice
        ? { enabled: !!qq.voice.enabled, provider: qq.voice.provider ?? '', tts: !!qq.voice.tts, voiceBaseUrl: qq.voice.voiceBaseUrl ?? '', voiceVoice: qq.voice.voiceVoice ?? '' }
        : null;
    }
    const values = [
      { label: zh ? '实现方式' : 'Provider', value: 'local' },
      { label: zh ? '发语音' : 'Send voice', value: 'true' },
      { label: zh ? '语音模型网址' : 'Voice base URL', value: `http://127.0.0.1:${port}` },
      { label: zh ? '音色' : 'Voice', value: voice },
      { label: zh ? 'TTS 模型名' : 'TTS model', value: 'tts-1' },
      { label: zh ? 'TTS 请求超时(秒)' : 'TTS timeout (s)', value: '120' },
    ];
    return {
      installed,
      httpApi: !!this.cfg.httpApi,
      port,
      voice,
      emotion: emotionName,
      emotionExtra: emotionName ? JSON.stringify({ emotion: emotionName }) : '',
      tokenSet: !!this.cfg.httpToken,
      path,
      values,
      current,
    };
  }

  /** 一键把本地语音接口的参数写进 QQ 插件配置（改完需重启 Coopanion 生效）。 */
  private async writeQqVoice(): Promise<unknown> {
    const port = this.cfg.httpPort || 9880;
    // 先把自己的接口开关写进配置（HTTP 服务本身要重启 World 才挂载，这里只改值）。
    if (!this.cfg.httpApi) this.opts.persist({ httpApi: true });
    if (!this.cfg.httpPort) this.opts.persist({ httpPort: port });
    const voice = this.cfg.voice.preset || DEFAULT_PRESET;
    if (this.hasCoreApi()) {
      if (!this.coreApiTarget()) throw new Error('Core 配置接口此刻不可用，请稍后重试。');
      const groups = await this.coreConfigGroups();
      const entry = groups ? this.findQqVoiceGroup(groups) : null;
      if (!entry) throw new Error('没有找到 QQ 插件配置（worlds.qqbot.voice），请先安装并启用 cortico-world-qq-final。');
      const supported = new Set(Object.keys(entry.group.schema?.properties ?? {}));
      const desired: Record<string, unknown> = {
        'worlds.qqbot.voice.enabled': true,
        'worlds.qqbot.voice.provider': 'local',
        'worlds.qqbot.voice.tts': true,
        'worlds.qqbot.voice.voiceBaseUrl': `http://127.0.0.1:${port}`,
        'worlds.qqbot.voice.voiceVoice': voice,
        'worlds.qqbot.voice.voiceTtsModel': 'tts-1',
        'worlds.qqbot.voice.voiceTimeout': 120,
      };
      const values = supported.size
        ? Object.fromEntries(Object.entries(desired).filter(([key]) => supported.has(key)))
        : desired;
      if (!Object.keys(values).length) throw new Error('QQ 语音配置组里没有可写入的字段。');
      await this.coreConfigSet(entry.group.id, values);
      return { ok: true, path: `Core API (${entry.group.id})`, backup: '', port, voice, tokenSet: !!this.cfg.httpToken };
    }
    const path = join(this.opts.botDir, 'config.json');
    let raw: any;
    try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error(`读不到部署配置：${path}`); }
    const qq = raw?.worlds?.qqbot;
    if (!qq) throw new Error('没有找到 QQ 插件配置（worlds.qqbot），请先安装并启用 cortico-world-qq-final。');
    qq.voice = { ...(qq.voice ?? {}) };
    qq.voice.enabled = true;
    qq.voice.provider = 'local';
    qq.voice.tts = true;
    qq.voice.voiceBaseUrl = `http://127.0.0.1:${port}`;
    qq.voice.voiceVoice = voice;
    qq.voice.voiceTtsModel = 'tts-1';
    qq.voice.voiceTimeout = 120;
    const backup = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    copyFileSync(path, backup);
    writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`);
    return { ok: true, path, backup, port, voice, tokenSet: !!this.cfg.httpToken };
  }

  /** 面板写配置：只接受已声明配置组里的键，按 schema 类型校验后写回。 */
  private setConfigValue(key: string, raw: unknown): unknown {
    const group = configGroups(this.uiLanguage).find((g) => key in ((g.schema as { properties?: Record<string, any> }).properties ?? {}));
    if (!group) throw new Error(`未知配置项：${key}`);
    const def = (group.schema as any).properties[key] as { type?: string; minimum?: number; maximum?: number };
    let value: string | number | boolean;
    if (def.type === 'boolean') {
      if (typeof raw !== 'boolean') throw new Error(`${key} 需要布尔值`);
      value = raw;
    } else if (def.type === 'number' || def.type === 'integer') {
      const n = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(n)) throw new Error(`${key} 需要数字`);
      if (def.type === 'integer' && !Number.isInteger(n)) throw new Error(`${key} 需要整数`);
      if (def.minimum !== undefined && n < def.minimum) throw new Error(`${key} 最小 ${def.minimum}`);
      if (def.maximum !== undefined && n > def.maximum) throw new Error(`${key} 最大 ${def.maximum}`);
      value = n;
    } else {
      value = String(raw ?? '');
    }
    const prefix = `worlds.${GPT_SOVITS_ID}.`;
    if (!key.startsWith(prefix)) throw new Error(`未知配置项：${key}`);
    const parts = key.slice(prefix.length).split('.');
    const patch: Record<string, any> = {};
    let cur = patch;
    for (let i = 0; i < parts.length - 1; i++) {
      cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
    // 记录「用户显式设过」：3.0 宿主不再让 World 读 Core 的 config.json，用这个标记判断是否尊重 0。
    if (key === `${prefix}playbackLead`) patch.playbackLeadSet = true;
    this.opts.persist(patch as DeepPartial<GptSovitsConfigSection>);
    if (key === `${prefix}translateEndpoint` || key === `${prefix}translateApiKeySecret` || key === `${prefix}translateModel`) {
      this.translationCache.clear();
    }
    // 接口开关、端口与令牌即时生效：关掉就停、改端口/令牌就重绑（端口被占时由面板说原因）。
    if (key === `${prefix}httpApi` || key === `${prefix}httpPort` || key === `${prefix}httpToken`) void this.reconcileHttpApi();
    if (key === `${prefix}gsvCppDir` || key === `${prefix}gsvCppUrl` || key === `${prefix}gsvCppDevice`) this.restartGsvIfRunning();
    if (key === `${prefix}torchDevice`) {
      const running = this.server.state().phase === 'ready' || this.server.state().phase === 'starting';
      if (this.localBackend() === 'torch' && running) void this.restartServer();
    }
    this.maybeAutoStartSoftvoice();
    this.syncPrefix();
    return { ok: true, key, value };
  }

  /** 面板数据面。 */
  async invoke(panel: string, method: string, args: unknown[]): Promise<unknown> {
    if (method === 'setConfigValue') return this.setConfigValue(String(args[0] ?? ''), args[1]);
    if (method === 'diagExport') return this.exportDiagnostics();
    if (method === 'qqGuide') return this.qqGuide();
    if (method === 'writeQqVoice') return this.writeQqVoice();
    if (method === 'rvcProbe') return this.rvcProbe();
    if (method === 'rvcWrite') return this.rvcWrite(args[0]);
    if (method === 'rvcTest') return this.rvcTest(String(args[0] ?? ''));
    if (method === 'httpApiState') return this.httpApiState();
    if (method === 'config') {
      return this.configSchema(String(args[0] ?? ''), String(args[1] ?? ''), args[2] === true);
    }
    // 「我已经有 GPT-SoVITS 了」：只读检查目录，挑一个用；也有「填地址连已有服务」的试连。
    if (method === 'findFolders') return findFolders();
    if (method === 'inspectFolder') return inspectFolder(String(args[0] ?? ''));
    // gsv.cpp：只读探测目录，不启动任何进程。
    if (method === 'gsvInspect') return inspectGsvDir(String(args[0] ?? ''));
    if (method === 'applyFolder') return this.applyFolder(args[0], (args[1] ?? {}) as FolderPick);
    if (method === 'probeService') return this.useService(String(args[0] ?? ''));
    if (method === 'useManaged') return this.useManagedRuntime();
    if (method === 'trainerState') return this.trainerGate().state();
    if (method === 'installTrainer') { const m = this.trainerGate(); void m.installDeps(); return m.state(); }
    if (method === 'downloadTrainerAssets') { const m = this.trainerGate(); void m.downloadAssets(); return m.state(); }
    if (method === 'startTrainer') { const m = this.trainerGate(); void m.start({ stopInference: args[0] === true }); return m.state(); }
    if (method === 'stopTrainer') { const m = this.trainerGate(); await m.stop(); return m.state(); }
    if (panel === 'voices') {
      switch (method) {
        case 'state': return this.panelState();
        case 'add': { const s = this.addCustomVoice(args); this.syncWeightsAfterVoiceChange(); return s; }
        case 'update': { const s = this.updateCustomVoice(args); this.syncWeightsAfterVoiceChange(); return s; }
        case 'remove': this.removeCustomVoice(String(args[0] ?? '')); this.syncWeightsAfterVoiceChange(); return this.panelState();
        case 'rename': {
          const [id, name] = [String(args[0] ?? ''), String(args[1] ?? '')];
          if (!name.trim()) throw new Error('音色名称不能为空。');
          const voices = this.cfg.voices ?? [];
          if (!voices.some((v) => v.id === id)) throw new Error('找不到这个自定义音色。');
          this.opts.persist({ voices: voices.map((v) => (v.id === id ? { ...v, name: name.trim() } : v)) });
          return this.panelState();
        }
        case 'use': {
          const id = String(args[0] ?? '');
          const cv = selectedCustomVoice(this.cfg.voices ?? [], id);
          // 预设音色（dfy）也能从这里直接选中，不必只走配置页。
          if (id && !cv && !isPreset(id)) throw new Error('找不到这个自定义音色。');
          this.opts.persist({ voice: { preset: id || DEFAULT_PRESET, name: cv?.name ?? '', audio: cv?.audio ?? '', text: cv?.text ?? '', emotion: '' } });
          // 换成自带权重的音色时，推理模型跟着对齐，并在回执里明确告诉用户。
          const align = this.alignModel(cv?.weights);
          this.syncWeightsAfterVoiceChange();
          this.syncPrefix();
          return { ...this.panelState(), notice: this.alignNotice(align, null) };
        }
        // 情绪：预设只读、自定义可增删改；自动判断开关打开时手动选择被拒绝。
        case 'setEmotionAuto': return this.setEmotionAuto(args[0] === true);
        // 权重拖拽上传：begin/chunk/end 走这里，避免依赖浏览器给出的本地路径。
        case 'weightUploadBegin': return this.weightUploadBegin(String(args[0] ?? ''));
        case 'weightUploadChunk': return this.weightUploadChunk(String(args[0] ?? ''), String(args[1] ?? ''));
        case 'weightUploadEnd': return this.weightUploadEnd(String(args[0] ?? ''));
        case 'weightUploadAbort': this.weightUploadAbort(String(args[0] ?? '')); return { ok: true };
        case 'emotionAdd': { const s = this.addEmotion(args); this.syncPrefix(); return s; }
        case 'emotionUpdate': { const s = this.updateEmotion(args); this.syncPrefix(); return s; }
        case 'emotionRemove': this.removeEmotion(String(args[0] ?? '')); this.syncPrefix(); return this.panelState();
        case 'useEmotion': { const s = this.useEmotion(String(args[0] ?? '')); this.syncPrefix(); return s; }
        case 'previewEmotion': return this.previewEmotion(args);
        // 云端设置的入口在「音色」页，实现与「语音」页同一套（转发过去，免得两份逻辑）。
        case 'setEngine':
        case 'saveCloudKey':
        case 'clearCloudKey':
        case 'setCloudField':
        case 'setCloudVoices':
        case 'refreshCloudVoices':
        case 'useCloudVoice':
        case 'softvoiceUseVoice':
        case 'softvoiceImport':
        case 'softvoiceCreate':
        case 'softvoiceRemoveVoice': {
          const result = await this.invoke('voice', method, args);
          this.syncPrefix();
          return result;
        }
        default: throw new Error(`未知方法 ${method}`);
      }
    }
    if (panel !== 'voice') throw new Error(`未知面板 ${panel}`);
    switch (method) {
      case 'state': return this.panelState();
      case 'install':
        if (this.engine() !== 'none') void this.install();
        return this.panelState();
      case 'cancel': this.runtime.cancel(); this.weights.cancel(); return this.panelState();
      case 'start':
        if (this.engine() === 'none') return this.panelState();
        this.serviceHeld = false;
        this.sleeping = false; this.sleepReason = null;
        void this.startServer();
        return this.panelState();
      case 'stop':
        this.serviceHeld = true;
        this.hush();
        await Promise.all([this.server.stop(), this.gsv.stop(), this.softvoice.stop()]);
        this.refreshPrefix();
        return this.panelState();
      case 'restart':
        if (this.engine() === 'none') return this.panelState();
        this.serviceHeld = false;
        void this.restartServer();
        return this.panelState();
      // 面板试听没有气泡要对齐，也不再等首块音频。
      case 'test': return this.speak(String(args[0] ?? ''), false, false);
      case 'hush': this.hush(); return this.panelState();
      case 'usage': return this.usage(args[0] === 'refresh');
      case 'setEngine': {
        if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
        const engine = args[0] === 'cloud' ? 'cloud' : args[0] === 'none' ? 'none' : 'local';
        const rawBackend = (args[1] as { localBackend?: string } | undefined)?.localBackend;
        const backend = rawBackend === 'gsv-cpp' ? 'gsv-cpp' : rawBackend === 'softvoice' ? 'softvoice' : 'torch';
        if (engine === 'local' && backend === 'softvoice') {
          const platformIssue = softvoicePlatformProblem();
          if (platformIssue) throw new Error(platformIssue);
        }
        // 换引擎/后端后，上一档的失败原因不该当成这一档的；清掉，等下一次合成再写。
        if (this.engine() !== engine || this.localBackend() !== backend) this.lastError = null;
        // 「不启用」不改本地后端选择，方便切回本地时沿用原来的 gsv / SoftVoice / PyTorch。
        this.opts.persist(engine === 'none' ? { ttsEngine: engine } : { ttsEngine: engine, localBackend: backend });
        // 同时只允许一个本机引擎占用显存/内存：切走的后端立即停止。
        if (engine === 'none') {
          this.hush();
          void this.server.stop();
          void this.gsv.stop();
          void this.softvoice.stop();
          this.softvoiceRunningSpec = null;
        } else if (engine === 'local' && backend === 'gsv-cpp') {
          void this.server.stop();
          void this.softvoice.stop();
          this.softvoiceRunningSpec = null;
        } else if (engine === 'local' && backend === 'softvoice') {
          void this.server.stop();
          void this.gsv.stop();
          this.softvoiceReportCache = null;
          this.softvoiceLastSwitchError = null;
          this.softvoiceFailedSpec = null;
        } else {
          void this.gsv.stop();
          void this.softvoice.stop();
          this.softvoiceRunningSpec = null;
        }
        // 切回本地且服务没起时，按 autoStart 拉起（云端 / 不启用从不启动本机服务）；
        // SoftVoice 未就绪（目录/包无效）时 canStart 为 false，不会自动启动。
        if (engine === 'local' && this.cfg.autoStart && !this.serviceHeld && !this.url() && this.canStart() && !this.launching && !this.softvoiceSwitching) {
          void this.startServer().finally(() => { this.launching = false; });
        }
        this.syncPrefix();
        return this.panelState();
      }
      case 'softvoiceInspect':
        return inspectSoftvoiceRuntime(String(args[0] ?? this.cfg.softvoiceDir ?? ''));
      case 'softvoiceSetDir': {
        if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
        const dir = String(args[0] ?? '').trim();
        this.softvoiceReportCache = null;
        this.softvoiceFailedSpec = null;
        this.softvoiceLastSwitchError = null;
        this.opts.persist({ softvoiceDir: dir });
        this.reconcileSoftvoiceConfig();
        this.maybeAutoStartSoftvoice();
        return this.panelState();
      }
      case 'softvoiceSetDevice': {
        const device = String(args[0] ?? '').trim();
        this.softvoiceFailedSpec = null;
        this.softvoiceLastSwitchError = null;
        this.opts.persist({ softvoiceDevice: device });
        this.reconcileSoftvoiceConfig();
        this.maybeAutoStartSoftvoice();
        return this.panelState();
      }
      case 'softvoiceInstall': {
        if (this.softvoiceActive() && this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
        void this.softvoiceJob.install().then(() => {
          this.softvoiceReportCache = null;
          if (this.softvoiceJob.status().phase === 'ready') {
            this.softvoiceFailedSpec = null;
            this.softvoiceLastSwitchError = null;
            this.maybeAutoStartSoftvoice();
          }
        });
        return this.panelState();
      }
      case 'softvoiceReinstall': {
        if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
        this.hush();
        await this.softvoice.stop();
        this.softvoiceRunningSpec = null;
        this.softvoiceReportCache = null;
        void this.softvoiceJob.install(true).then(() => {
          this.softvoiceReportCache = null;
          if (this.softvoiceJob.status().phase === 'ready') {
            this.softvoiceFailedSpec = null;
            this.softvoiceLastSwitchError = null;
            this.maybeAutoStartSoftvoice();
          }
        });
        return this.panelState();
      }
      case 'softvoiceCancelInstall':
        this.softvoiceJob.cancel();
        this.softvoicePortableJob.cancel();
        return this.panelState();
      case 'softvoiceInstallPortable': {
        if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
        if (process.platform !== 'win32') throw new Error('SoftVoice 便携运行时目前只有 Windows x64 版；macOS 请自备完整运行时目录');
        void this.softvoicePortableJob.install().then(() => {
          if (this.softvoicePortableJob.status().phase === 'ready') {
            this.softvoiceFailedSpec = null;
            this.softvoiceLastSwitchError = null;
            this.maybeAutoStartSoftvoice();
          }
        });
        return this.panelState();
      }
      case 'softvoiceCancelInstallPortable':
        this.softvoicePortableJob.cancel();
        return this.panelState();
      case 'softvoiceStart': {
        const platformIssue = softvoicePlatformProblem();
        if (platformIssue) throw new Error(platformIssue);
        this.serviceHeld = false;
        this.sleeping = false; this.sleepReason = null;
        this.softvoiceFailedSpec = null;
        this.softvoiceLastSwitchError = null;
        void this.startServer();
        return this.panelState();
      }
      case 'softvoiceStop':
        this.serviceHeld = true;
        this.hush();
        this.softvoiceRunningSpec = null;
        await this.softvoice.stop();
        return this.panelState();
      case 'softvoiceRestart': {
        if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
        this.serviceHeld = false;
        this.sleeping = false; this.sleepReason = null;
        this.softvoiceRunningSpec = null;
        this.softvoiceFailedSpec = null;
        this.softvoiceLastSwitchError = null;
        await this.restartServer();
        return this.panelState();
      }
      case 'softvoiceImport': {
        if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
        const name = String(args[0] ?? '');
        const base64 = String(args[1] ?? '');
        if (!base64) throw new Error('请选择不超过 2 MiB 的音色包 ZIP');
        const bytes = Buffer.from(base64, 'base64');
        importSoftvoiceZip(this.opts.dataDir, name, bytes);
        return this.panelState();
      }
      case 'softvoiceCreate': {
        if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
        const [wavB64, name, text, id, language] = args.map((a) => String(a ?? ''));
        const bytes = Buffer.from(wavB64, 'base64');
        createSoftvoicePack(this.opts.dataDir, bytes, {
          name, text, id: id.trim() || undefined, language: (language ?? '').trim() || undefined,
        });
        return this.panelState();
      }
      case 'softvoiceRemoveVoice': {
        if (this.softvoiceSwitching) throw new Error('正在切换 SoftVoice 音色，请稍后');
        const key = String(args[0] ?? '');
        if (this.softvoicePresets().some((p) => p.key === key)) throw new Error('内置预设音色不能删除。');
        const owned = emotionsOf(this.cfg.emotions ?? [], key);
        if (owned.length) {
          this.opts.persist({
            emotions: (this.cfg.emotions ?? []).filter((e) => e.voice !== key),
            ...(owned.some((e) => e.id === this.cfg.voice.emotion) ? { voice: { emotion: '' } } : {}),
          });
          for (const e of owned) {
            rmSync(e.audio, { force: true });
            rmSync(emotionFeatureCache(e.audio), { force: true });
          }
          this.warnedEmotions.clear();
        }
        removeSoftvoicePack(this.opts.dataDir, key, this.softvoiceVoiceKey());
        return this.panelState();
      }
      case 'softvoiceUseVoice': return this.useSoftvoiceVoice(String(args[0] ?? ''));
      case 'setGsvDir': {
        const dir = String(args[0] ?? '').trim();
        this.gsvReportCache = null;
        this.opts.persist({ gsvCppDir: dir, ttsEngine: 'local', localBackend: 'gsv-cpp' });
        this.restartGsvIfRunning();
        return this.panelState();
      }
      case 'setGsvUrl': {
        const url = String(args[0] ?? '').trim();
        this.opts.persist({ gsvCppUrl: url, ttsEngine: 'local', localBackend: 'gsv-cpp' });
        this.restartGsvIfRunning();
        return this.panelState();
      }
      case 'setGsvDevice': {
        const device = normalizeGsvDevice(args[0]);
        this.opts.persist({ gsvCppDevice: device });
        this.restartGsvIfRunning();
        return this.panelState();
      }
      case 'setTorchDevice': {
        const raw = String(args[0] ?? '').trim();
        const device = /^\d+$/.test(raw) ? raw : '';
        this.opts.persist({ torchDevice: device });
        const running = this.server.state().phase === 'ready' || this.server.state().phase === 'starting';
        if (this.localBackend() === 'torch' && running) void this.restartServer();
        return this.panelState();
      }
      case 'gsvInstall': {
        this.opts.persist({ ttsEngine: 'local', localBackend: 'gsv-cpp' });
        void this.gsvJob.install().then(() => {
          if (this.gsvJob.status().phase !== 'ready') return;
          this.gsvReportCache = null;
          this.opts.persist({ gsvCppDir: this.gsvJob.dir() });
        });
        return this.panelState();
      }
      case 'gsvReinstall': {
        this.opts.persist({ ttsEngine: 'local', localBackend: 'gsv-cpp' });
        this.hush();
        // 重新下载并替换：下载前先停掉 gsv 服务，规避替换/解压时文件被占用。
        await this.gsv.stop();
        this.gsvReportCache = null;
        // 用户明确要求重新下载并替换：绕开 install() 的「已装好就跳过」。
        void this.gsvJob.install(true).then(() => {
          if (this.gsvJob.status().phase !== 'ready') return;
          this.gsvReportCache = null;
          this.opts.persist({ gsvCppDir: this.gsvJob.dir() });
        });
        return this.panelState();
      }
      case 'gsvCancelInstall':
        this.gsvJob.cancel();
        return this.panelState();
      case 'saveCloudKey': {
        const mask = this.cloudKeys.save(String(args[0] ?? ''));
        this.opts.persist({ cloudKeyMask: mask });
        this.log.info('云端密钥已保存（加密存储，明文不回显）', { mask });
        this.syncPrefix();
        return this.panelState();
      }
      case 'clearCloudKey':
        this.cloudKeys.clear();
        this.opts.persist({ cloudKeyMask: '' });
        this.syncPrefix();
        return this.panelState();
      case 'setCloudField': {
        const key = String(args[0] ?? '');
        const allowed = ['cloudProvider', 'cloudBaseUrl', 'cloudModel', 'cloudVoiceId', 'cloudInstructions', 'cloudTimeoutMs', 'cloudRegion', 'cloudGroupId', 'cloudAppId', 'cloudCluster'] as const;
        if (!(allowed as readonly string[]).includes(key)) throw new Error(`不允许写这个字段：${key}`);
        // 换厂商：填好该家的默认地址/模型/音色，附加项（区域）保留用户已填的值。
        if (key === 'cloudProvider') {
          const spec = cloudProvider(String(args[1] ?? ''));
          this.lastError = null;
          this.opts.persist({
            cloudProvider: providerIdForStore(spec),
            cloudBaseUrl: spec.baseUrl,
            cloudModel: spec.model,
            cloudVoiceId: spec.voice,
            // 各家的音色 id 不通用：换厂商时清空面板清单，免得把上一家的 id 发给这一家。
            cloudVoices: [],
          });
          this.syncPrefix();
          return this.panelState();
        }
        const value = key === 'cloudTimeoutMs'
          ? Math.max(5000, Math.min(300000, Number(args[1]) || 60_000))
          : String(args[1] ?? '').trim();
        this.opts.persist({ [key]: value } as Partial<GptSovitsConfigSection>);
        // 改了地址/模型/音色/区域之后，上一次的失败信息多半已经过期，别让红字一直挂着吓人。
        if (key !== 'cloudGroupId') this.lastError = null;
        this.syncPrefix();
        return this.panelState();
      }
      case 'setCloudVoices': {
        const raw = Array.isArray(args[0]) ? args[0] as Array<Record<string, unknown>> : [];
        const voices: CloudVoice[] = raw
          .map((v): CloudVoice => {
            const id = String(v.id ?? '').trim();
            const name = String(v.name ?? '').trim();
            const voice: CloudVoice = { id, name: name || id };
            if (v.official === true) voice.official = true;
            if (v.personal === true) voice.personal = true;
            const language = String(v.language ?? '').trim();
            if (language) voice.language = language;
            return voice;
          })
          .filter((v) => v.id);
        const keep = voices.some((v) => v.id === this.cfg.cloudVoiceId);
        this.opts.persist({ cloudVoices: voices, ...(keep ? {} : { cloudVoiceId: voices[0]?.id ?? '' }) });
        this.syncPrefix();
        return this.panelState();
      }
      case 'refreshCloudVoices': return this.refreshCloudVoices(String(args[0] ?? ''));
      case 'useCloudVoice': {
        const id = String(args[0] ?? '').trim();
        if (!id) throw new Error('音色 id 不能为空。');
        const name = String(args[1] ?? '').trim() || id;
        // 点「使用」就写入并选中：清单里没有的 id（例如拉取后手工补的）也一并收进清单，
        // 这样「音色」下拉立刻能显示它，用户不用再手填一遍。
        const voices = [...(this.cfg.cloudVoices ?? [])];
        if (!voices.some((v) => v.id === id)) voices.push({ id, name });
        this.lastError = null;
        this.opts.persist({ cloudVoices: voices, cloudVoiceId: id });
        this.syncPrefix();
        return { ...this.panelState(), notice: { code: 'cloudVoiceSelected', name } };
      }
      case 'setStreamingOff':
        this.opts.persist({ streamingOff: args[0] === true });
        return this.panelState();
      case 'setRecommendHints':
        this.opts.persist({ recommendHints: args[0] !== false });
        return this.panelState();
      case 'setVoice': this.saveVoice(String(args[0] ?? ''), String(args[1] ?? ''), String(args[2] ?? '')); this.syncWeightsAfterVoiceChange(); this.syncPrefix(); return this.panelState();
      case 'resetVoice': this.opts.persist({ voice: { preset: DEFAULT_PRESET, audio: '', text: '', emotion: '' } }); this.syncWeightsAfterVoiceChange(); this.syncPrefix(); return this.panelState();
      case 'addVoice': { const s = this.addCustomVoice(args); this.syncWeightsAfterVoiceChange(); this.syncPrefix(); return s; }
      case 'updateVoice': { const s = this.updateCustomVoice(args); this.syncWeightsAfterVoiceChange(); this.syncPrefix(); return s; }
      case 'renameVoice': {
        const [id, name] = [String(args[0] ?? ''), String(args[1] ?? '')];
        if (!name.trim()) throw new Error('音色名称不能为空。');
        const voices = this.cfg.voices ?? [];
        const target = voices.find((v) => v.id === id);
        if (!target) throw new Error('找不到这个自定义音色。');
        this.opts.persist({ voices: voices.map((v) => (v.id === id ? { ...v, name: name.trim() } : v)) });
        return this.panelState();
      }
      case 'removeVoice': this.removeCustomVoice(String(args[0] ?? '')); this.syncWeightsAfterVoiceChange(); this.syncPrefix(); return this.panelState();
      case 'uninstall': return this.uninstall(String(args[0] ?? ''));
      case 'useVoice': {
        const id = String(args[0] ?? '');
        if (id && !selectedCustomVoice(this.cfg.voices ?? [], id)) throw new Error('找不到这个自定义音色。');
        const cv = id ? selectedCustomVoice(this.cfg.voices ?? [], id) : null;
        this.opts.persist({ voice: { preset: id || DEFAULT_PRESET, audio: cv?.audio ?? '', text: cv?.text ?? '', emotion: '' } });
        const align = this.alignModel(cv?.weights);
        this.syncWeightsAfterVoiceChange();
        this.syncPrefix();
        return { ...this.panelState(), notice: this.alignNotice(align, null) };
      }
      default: throw new Error(`未知方法 ${method}`);
    }
  }

  /** 全局路径检查：只看模型/运行时目录（方案 A：SoftVoice 已单独硬拒绝，其它只提示）。 */
  private localPathWarnings(): LocalPathWarning[] {
    const out: LocalPathWarning[] = [];
    const check = (target: LocalPathTarget, value: string | null | undefined): void => {
      const path = (value ?? '').trim();
      if (path && /[^\x00-\x7F]/.test(path)) out.push({ target, path });
    };
    check('runtimesRoot', this.opts.runtimesRoot());
    check('modelsRoot', this.opts.modelsRoot());
    check('runtimeDir', this.cfg.runtimeDir);
    check('gsvCppDir', this.cfg.gsvCppDir);
    check('softvoiceDir', this.cfg.softvoiceDir);
    return out;
  }

  /** 包一层日志器，记录最近消息文本（不记录附加参数，避免文本/密钥进入诊断包）。 */
  private tapLogger(base: Logger): Logger {
    return new Proxy(base, {
      get: (target, prop, receiver) => {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        if (prop === 'info' || prop === 'warn' || prop === 'error' || prop === 'debug') {
          return (...args: unknown[]) => {
            const first = args[0];
            const message = typeof first === 'string'
              ? first
              : (() => { try { return JSON.stringify(first ?? ''); } catch { return String(first); } })();
            this.recentLogs.push(`[${nowIso(this.opts.timezone)}] ${String(prop)} ${message}`.slice(0, 500));
            if (this.recentLogs.length > 120) this.recentLogs.shift();
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return (value as (...a: unknown[]) => unknown).bind(target);
      },
    }) as Logger;
  }

  /** 导出脱敏诊断包到 dataDir/diagnostics（JSON）：不含密钥、聊天原文与音频。 */
  private exportDiagnostics(): { path: string; bytes: number; generatedAt: string } {
    const now = new Date();
    const generatedAt = now.toISOString();
    const stamp = generatedAt.replace(/[:.]/g, '-');
    let pkg = { name: '', version: '' };
    try {
      const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { name?: string; version?: string };
      pkg = { name: String(raw.name ?? ''), version: String(raw.version ?? '') };
    } catch { /* 版本读不到不影响诊断 */ }
    const cfg = this.cfg;
    const sfReport = this.softvoiceReport();
    const sfHealth = this.softvoice.snapshot().health;
    const gsvReport = this.gsvReport();
    const verifyDir = join(this.opts.dataDir, 'softvoice', 'verify-cache');
    let verifyFiles = 0;
    try { if (existsSync(verifyDir)) verifyFiles = readdirSync(verifyDir).length; } catch { /* ignore */ }
    const healthSubset = sfHealth ? {
      ready: sfHealth.ready === true,
      phase: typeof sfHealth.phase === 'string' ? sfHealth.phase : undefined,
      sampleRate: sfHealth.sampleRate,
      language: sfHealth.language,
      backend: sfHealth.backend,
      device: sfHealth.device,
      deviceType: sfHealth.deviceType,
      devices: sfHealth.devices,
      gate: sfHealth.gate,
      fast: sfHealth.fast,
      cache: sfHealth.cache,
      engineVersion: typeof sfHealth.engineVersion === 'string' ? sfHealth.engineVersion : undefined,
      voice: sfHealth.voice ? { key: sfHealth.voice.key, name: sfHealth.voice.name, frames: sfHealth.voice.frames } : undefined,
    } : null;
    const payload = {
      format: 1,
      generatedAt,
      plugin: pkg,
      platform: { platform: process.platform, arch: process.arch, release: release(), node: process.version },
      config: {
        ttsEngine: this.engineSelected(), localBackend: this.localBackend(), tierSetting: cfg.tier, tier: this.tier(),
        voiceModel: this.version(), textLang: cfg.textLang, promptLanguage: cfg.promptLanguage,
        playbackMode: normalizePlaybackMode(cfg.playbackMode), playbackLead: cfg.playbackLead ?? 0, gsvLeadMs: cfg.gsvLeadMs,
        idleMinutes: cfg.idleMinutes, lowMemorySleepMiB: cfg.lowMemorySleepMiB ?? 0, autoStart: cfg.autoStart, streamingOff: cfg.streamingOff === true,
        maxVramGb: cfg.maxVramGb, saveAudio: cfg.saveAudio, saveKeepHours: cfg.saveKeepHours, shareAudio: cfg.shareAudio, playLocally: cfg.playLocally,
        httpApi: cfg.httpApi, httpPort: cfg.httpPort, channelVoice: cfg.channelVoice, qqbotVoice: cfg.qqbotVoice,
        rvcEnabled: cfg.rvc?.enabled === true, emotionAuto: cfg.emotionAuto === true,
        gsvCppDevice: normalizeGsvDevice(cfg.gsvCppDevice), softvoiceDevice: cfg.softvoiceDevice ?? '', torchDevice: cfg.torchDevice ?? '',
        translate: {
          endpoint: cfg.translateEndpoint ?? '', model: cfg.translateModel ?? '',
          keyNameSet: !!String(cfg.translateApiKeySecret ?? '').trim(), ready: this.autoTranslate(),
        },
        cloud: {
          provider: this.cloudSpec().id, baseUrl: cfg.cloudBaseUrl, model: cfg.cloudModel, voiceId: this.cloudVoiceId(),
          ready: this.cloudReady(), timeoutMs: cfg.cloudTimeoutMs, keySet: this.cloudKeys.has(),
        },
      },
      state: {
        sleeping: this.sleeping, sleepReason: this.sleepReason, lastError: this.lastError ?? null,
        softvoiceLastSwitchError: this.softvoiceLastSwitchError ?? null, backendKind: this.backend().kind,
      },
      gpu: { vendor: this.gpu, cudaFound: this.cuda === true, amd: this.amd, probe: { status: this.gpuProbe, error: this.gpuProbeError } },
      engine: {
        server: { ...this.server.state() },
        gsv: {
          device: normalizeGsvDevice(cfg.gsvCppDevice),
          deviceActual: this.gsvActualDevice(),
          devices: this.gsvActive() ? this.gsvDevicesForPanel() : [],
          report: gsvReport ? { ok: gsvReport.ok, problem: gsvReport.problem, root: gsvReport.root } : null,
          server: { ...this.gsv.state() },
        },
        softvoice: {
          configuredDir: cfg.softvoiceDir ?? '',
          dir: this.softvoiceRuntimeDir(),
          runtime: sfReport ? { ok: sfReport.ok, version: sfReport.version, full: sfReport.full, speechOnly: sfReport.speechOnly, problem: sfReport.problem } : null,
          deviceSelected: (cfg.softvoiceDevice ?? '').trim(),
          deviceActual: this.softvoiceActive() ? ((sfHealth?.device as string | undefined) ?? null) : null,
          devices: this.softvoiceActive() ? this.softvoiceDevicesForPanel() : [],
          server: { ...this.softvoice.state() },
          health: healthSubset,
          verifyCache: { present: existsSync(verifyDir), files: verifyFiles },
        },
      },
      stats: { current: this.statsState(), windows: {
        torch: this.rtfWindows.torch.summary(),
        'gsv-cpp': this.rtfWindows['gsv-cpp'].summary(),
        softvoice: this.rtfWindows.softvoice.summary(),
      } },
      logs: { recent: [...this.recentLogs] },
      redacted: ['secrets/keys/tokens', 'chat text', 'audio'],
    };
    const dir = join(this.opts.dataDir, 'diagnostics');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `voice-diagnostics-${stamp}.json`);
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    writeFileSync(file, json, 'utf8');
    const bytes = Buffer.byteLength(json);
    this.log.info('已导出脱敏诊断包', { file, bytes });
    return { path: file, bytes, generatedAt };
  }

  panelState(): PanelState {
    this.syncLanguage();
    this.settlePreset();
    const b = this.backend();
    const voice = this.softvoiceActive() ? null : this.voice();
    const trained = this.trained();
    const softvoicePresets = this.softvoicePresets();
    const softvoicePresetKeys = new Set(softvoicePresets.map((p) => p.key));
    const emotionVoiceId = this.softvoiceActive() ? this.softvoiceCurrentVoiceKey() : this.currentVoiceId();
    const activeEmotions = this.emotionRefs(emotionVoiceId);
    this.reconcileSoftvoiceConfig();
    return {
      backend: b.kind,
      pathWarnings: this.localPathWarnings(),
      engine: this.engineSelected(),
      localBackend: this.localBackend(),
      /** 只在 PyTorch 档有意义的「关闭流式输出」开关。 */
      streamingOff: this.cfg.streamingOff === true,
      /** 是否显示引擎推荐行；点「不再提醒」后为 false。 */
      recommendHints: this.cfg.recommendHints !== false,
      stats: this.statsState(),
      recommend: this.recommendationState(),
      setup: {
        mode: b.kind,
        runtimeDir: this.cfg.runtimeDir,
        serverUrl: this.cfg.serverUrl,
        localService: !this.cfg.serverUrl.trim() || isLocalService(this.cfg.serverUrl),
        ready: b.kind === 'remote' ? !!this.cfg.serverUrl.trim()
          : b.kind === 'own' ? isRuntimeDir(b.dir) && existsSync(join(b.dir, 'tools', 'portable_runtime.py'))
            : this.runtime.status().phase === 'ready',
      },
      gsv: {
        dir: this.gsvDir(),
        url: this.cfg.gsvCppUrl ?? '',
        device: normalizeGsvDevice(this.cfg.gsvCppDevice),
        deviceActual: this.gsvActualDevice(),
        devices: this.gsvActive() ? this.gsvDevicesForPanel() : [],
        report: this.gsvReport(),
        job: { ...this.gsvJob.status(), dir: this.gsvJob.dir(), bytes: this.gsvJob.bytes() },
        server: { ...this.gsv.state(), warming: this.warming, warmed: this.warmed },
        trainedIgnored: this.gsvActive() && !!trained.weights,
      },
      softvoice: {
        dir: this.softvoiceRuntimeDir(),
        configuredDir: this.cfg.softvoiceDir ?? '',
        managedDir: this.softvoiceJob.dir(),
        runtime: this.softvoiceReport(),
        fullRuntime: this.softvoiceFullReport(),
        job: { ...this.softvoiceJob.status(), dir: this.softvoiceJob.dir(), bytes: this.softvoiceJob.bytes() },
        portable: {
          dir: this.softvoicePortableJob.dir(),
          runtime: this.softvoicePortableReport(),
          job: { ...this.softvoicePortableJob.status(), dir: this.softvoicePortableJob.dir(), bytes: this.softvoicePortableJob.bytes() },
        },
        server: { ...this.softvoice.snapshot(), warming: this.warming, warmed: this.warmed },
        voiceKey: this.softvoiceVoiceKey() || 'builtin',
        activeVoiceKey: this.softvoice.state().phase === 'ready'
          ? this.softvoice.state().voiceKey
          : this.softvoiceVoiceKey() || 'builtin',
        pendingVoiceKey: this.softvoicePendingVoiceKey,
        switching: this.softvoiceSwitching,
        emotion: this.softvoiceActive() ? this.softvoiceSelectedEmotion() : '',
        voices: listSoftvoicePacks(this.opts.dataDir).filter((v) => !softvoicePresetKeys.has(v.key)),
        presets: softvoicePresets,
        builtin: { key: 'builtin', name: 'soft-child-design-2' },
        lastSwitchError: this.softvoiceLastSwitchError,
        platformSupported: softvoicePlatformSupported(),
        downloadPublished: process.platform === 'win32' || (process.platform === 'darwin' && softvoiceMacRuntimePublished()),
        deviceSelected: (this.cfg.softvoiceDevice ?? '').trim(),
        deviceActual: this.softvoiceActive() ? ((this.softvoice.snapshot().health?.device as string | undefined) ?? null) : null,
        devices: this.softvoiceActive() ? this.softvoiceDevicesForPanel() : [],
        languageUnsupported: this.softvoiceActive() && this.cfg.textLang === 'yue' ? 'yue' : null,
      },
      languageUnsupported: !this.softvoiceActive() && (this.engine() === 'local' || this.engine() === 'cloud')
        && (SOFTVOICE_ONLY_LANGS as readonly string[]).includes(this.cfg.textLang)
        ? this.cfg.textLang
        : null,
      sleepReason: this.sleepReason,
      mismatch: this.modelMismatch() ?? undefined,
      cloud: {
        baseUrl: this.cfg.cloudBaseUrl,
        model: this.cfg.cloudModel,
        voiceId: this.cloudVoiceId(),
        instructions: this.cfg.cloudInstructions ?? '',
        voices: this.cloudVoiceOptions(),
        autoVoices: this.usingDefaultCloudVoices(),
        presetMismatch: !isOpenAiBase(this.cfg.cloudBaseUrl) && OPENAI_VOICES.some((v) => v.id === this.cloudVoiceId()),
        keyMask: this.cfg.cloudKeyMask || '',
        keySet: this.cloudKeys.has(),
        timeoutMs: this.cfg.cloudTimeoutMs,
        ready: this.cloudReady(),
        provider: this.cloudSpec().id,
        providerFallback: hiddenCloudProviderId(this.cfg.cloudProvider ?? ''),
        region: this.cfg.cloudRegion ?? '',
        groupId: this.cfg.cloudGroupId ?? '',
        appId: this.cfg.cloudAppId ?? '',
        cluster: this.cfg.cloudCluster ?? '',
        canListVoices: this.cloudSpec().voiceList,
      },
      platform: process.platform,
      tierSetting: this.cfg.tier,
      tier: this.tier(),
      torchDevice: {
        selected: this.torchDeviceIndex() === null ? '' : String(this.torchDeviceIndex()),
        devices: this.tier() === 'cuda'
          ? this.nvidiaDevices().map((d) => ({ index: d.index, name: d.name }))
          : this.tier() === 'rocm'
            ? this.rocmDevices().map((d) => ({ index: d.index, name: d.name, arch: d.arch }))
            : [],
      },
      cudaFound: this.cuda === true,
      amd: this.amd,
      gpu: this.gpu,
      gpuProbe: { status: this.gpuProbe, error: this.gpuProbeError },
      version: this.gsvActive() ? 'v5turbo' : this.version(),
      runtime: { ...this.runtime.status(), dir: b.kind === 'remote' ? b.url : b.dir, published: this.runtime.published(), bytes: this.runtime.bytes(), own: b.kind === 'own' && isRuntimeDir(b.dir) },
      weights: { ...this.weights.status(), dir: this.weights.dir(), bytes: this.weights.bytes() },
      trained,
      server: { ...this.server.state(), warming: this.warming, warmed: this.warmed },
      voice: voice ? { audio: voice.audio, text: voice.text, preset: voice.preset, emotion: voice.emotion ?? '' } : null,
      voices: (this.cfg.voices ?? []).map((v) => ({ id: v.id, name: v.name, audio: v.audio, text: v.text, weights: v.weights, selected: v.id === this.cfg.voice.preset, emotionCount: emotionsOf(this.cfg.emotions ?? [], v.id).length })),
      emotionAuto: this.cfg.emotionAuto === true,
      emotions: activeEmotions,
      emotionBudget: { used: (emotionVoiceId ? 1 : 0) + activeEmotions.length, limit: MAX_EMOTIONS_PER_VOICE },
      queue: this.queue.length + (this.current ? 1 : 0),
      playing: this.player.playing,
      lastError: this.lastError,
      lastSpoken: this.lastSpoken,
      output: this.server.output().slice(-12),
    };
  }

  /** 扫描已安装的运行时与权重，给出体积；`refresh` 跳过 10 分钟缓存。 */
  async usage(refresh = false): Promise<UsageState> {
    const now = Date.now();
    if (!refresh && this.usageCache && now - this.usageCache.at < 600_000) return this.usageCache.data;
    const items: UsageItem[] = [];
    const root = join(this.opts.runtimesRoot(), 'gpt-sovits', RUNTIME_VERSION);
    let entries: import('node:fs').Dirent[] = [];
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { /* 还没装过 */ }
    for (const entry of entries) {
      const path = join(root, entry.name);
      if (!entry.isDirectory() || isLinkEntry(path)) continue;
      const kind: UsageKind | null = entry.name.endsWith('.partial') ? 'partial'
        : /\.old-\d+$/.test(entry.name) ? 'stale'
          : (entry.name === 'cuda' || entry.name === 'rocm' || entry.name === 'cpu') ? 'runtime'
            : null;
      if (!kind) continue;
      // 运行时是几万个文件，递归量要几十秒；面板用解压后的实测估算，标 ≈。
      const tier: Tier | null = entry.name.startsWith('cuda') ? 'cuda'
        : entry.name.startsWith('rocm') ? 'rocm'
          : entry.name.startsWith('cpu') ? 'cpu' : null;
      const bytes = kind === 'partial' ? topLevelBytes(path) : tier ? RUNTIME_EXTRACT_BYTES[tier] : 0;
      items.push({ id: entry.name, kind, dir: path, bytes, estimated: true });
    }
    // gsv.cpp 一键包与 PyTorch 运行时并列，目录结构是 `gsv-cpp/<版本>`，单独扫一层。
    const gsvRoot = join(this.opts.runtimesRoot(), 'gsv-cpp');
    try { entries = readdirSync(gsvRoot, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      const path = join(gsvRoot, entry.name);
      if (!entry.isDirectory() || isLinkEntry(path)) continue;
      if (entry.name === GSV_VERSION) {
        items.push({ id: entry.name, kind: 'gsv', dir: path, bytes: GSV_EXTRACT_BYTES, estimated: true });
      } else if (entry.name === `${GSV_VERSION}.partial`) {
        items.push({ id: entry.name, kind: 'gsv-partial', dir: path, bytes: topLevelBytes(path), estimated: true });
      } else if (entry.name.startsWith(`${GSV_VERSION}.old-`)) {
        items.push({ id: entry.name, kind: 'stale', dir: path, bytes: GSV_EXTRACT_BYTES, estimated: true });
      }
    }
    // SoftVoice 托管完整/便携运行时（用户自备的 softvoiceDir 不在托管目录，永不统计/删除）。
    const softRoot = join(this.opts.runtimesRoot(), 'softvoice');
    try { entries = readdirSync(softRoot, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      const path = join(softRoot, entry.name);
      if (!entry.isDirectory() || isLinkEntry(path)) continue;
      if (entry.name === SOFTVOICE_VERSION) {
        items.push({ id: entry.name, kind: 'softvoice', dir: path, bytes: SOFTVOICE_EXTRACT_BYTES, estimated: true });
      } else if (entry.name === `${SOFTVOICE_VERSION}.partial`) {
        items.push({ id: entry.name, kind: 'softvoice-partial', dir: path, bytes: topLevelBytes(path), estimated: true });
      } else if (entry.name.startsWith(`${SOFTVOICE_VERSION}.old-`)) {
        items.push({ id: entry.name, kind: 'stale', dir: path, bytes: SOFTVOICE_EXTRACT_BYTES, estimated: true });
      } else if (entry.name === `${SOFTVOICE_VERSION}-portable`) {
        items.push({ id: entry.name, kind: 'softvoice-portable', dir: path, bytes: SOFTVOICE_EXTRACT_BYTES, estimated: true });
      } else if (entry.name === `${SOFTVOICE_VERSION}-portable.partial`) {
        items.push({ id: entry.name, kind: 'softvoice-portable-partial', dir: path, bytes: topLevelBytes(path), estimated: true });
      } else if (entry.name.startsWith(`${SOFTVOICE_VERSION}-portable.old-`)) {
        items.push({ id: entry.name, kind: 'stale', dir: path, bytes: SOFTVOICE_EXTRACT_BYTES, estimated: true });
      }
    }
    const weightsDir = this.weights.dir();
    // 权重只有几十个文件，递归量很快，给准确值。
    if (existsSync(weightsDir)) items.push({ id: 'weights', kind: 'weights', dir: weightsDir, bytes: dirBytes(weightsDir) });
    items.sort((a, b) => b.bytes - a.bytes);
    const data: UsageState = { items, total: items.reduce((n, item) => n + item.bytes, 0), scannedAt: nowIso(this.opts.timezone) };
    this.usageCache = { at: now, data };
    return data;
  }

  /** 删掉一项：先停服务（Windows 上服务开着时删文件会被占用），再按联接安全的方式整目录删除。 */
  private async uninstall(id: string): Promise<{ usage: UsageState; removed: { id: string; bytes: number } }> {
    const current = await this.usage(true);
    const item = current.items.find((i) => i.id === id);
    if (!item) throw new Error(`没有可卸载的「${id}」`);
    this.hush();
    await Promise.all([this.server.stop(), this.gsv.stop(), this.softvoice.stop()]);
    this.softvoiceRunningSpec = null;
    try {
      removeTreeSafely(item.dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EBUSY') throw new Error('文件仍被占用：请先停止推理服务再试一次。');
      throw err;
    }
    this.usageCache = null;
    this.log.info('已卸载模型文件', { id, dir: item.dir, bytes: item.bytes });
    return { usage: await this.usage(true), removed: { id: item.id, bytes: item.bytes } };
  }
}

/** 没检测到 NVIDIA 时的显卡厂商；定义在 `gpu.ts`，这里转出给现有引用。 */
export type { GpuVendor } from './gpu.ts';

/** 「已安装模型」里的一项：运行时档、没下完的运行时、旧运行时残留、GPT-SoVITS 权重，或 gsv.cpp 一键包。 */
export type UsageKind = 'runtime' | 'partial' | 'stale' | 'weights' | 'gsv' | 'gsv-partial' | 'softvoice' | 'softvoice-partial' | 'softvoice-portable' | 'softvoice-portable-partial';

export interface UsageItem {
  /** 目录名：`cuda` / `rocm` / `cpu` / `cuda.partial` / `cuda.old-…` / `weights`。 */
  id: string;
  kind: UsageKind;
  dir: string;
  bytes: number;
  /** 运行时目录太大没法每次递归量，`bytes` 是解压后的实测估算值。 */
  estimated?: boolean;
}

export interface UsageState {
  items: UsageItem[];
  /** 全部卸载后可释放的字节数。 */
  total: number;
  scannedAt: string;
}

/** 面板操作的一次性回执：换音色自动对齐推理模型，或权重与推理模型版本不一致。 */
export type PanelNotice =
  | { code: 'modelSwitched'; model: ModelVersion }
  | { code: 'weightsMismatch'; want: ModelVersion; current: ModelVersion }
  | { code: 'cloudVoicesPulled'; count: number; kept: number; total: number; keywordMode: 'server' | 'local' | '' }
  /** 点「使用」选中了某个云端音色（id 已写入配置）。 */
  | { code: 'cloudVoiceSelected'; name: string };

export type LocalPathTarget = 'runtimesRoot' | 'modelsRoot' | 'runtimeDir' | 'gsvCppDir' | 'softvoiceDir';
export interface LocalPathWarning { target: LocalPathTarget; path: string }
export interface PanelState {
  backend: Backend['kind'];
  /** 模型/运行时目录含中文或非 ASCII 字符时的全局提示列表；只提示，不拦截（SoftVoice 自身仍硬拒绝）。 */
  pathWarnings: LocalPathWarning[];
  /** 当前合成引擎：本地 / 云端 / 不启用（手动切换）；`null` = 还没选，面板只显示选择提示。 */
  engine: 'local' | 'cloud' | 'none' | null;
  /** 本地这一侧是怎么接上的：托管下载 / 自备目录 / 已有服务。 */
  setup: { mode: Backend['kind']; runtimeDir: string; serverUrl: string; localService: boolean; ready: boolean };
  /** 本地后端：PyTorch 原版、gsv.cpp 加速（实验，仅 V5），或 SoftVoice 轻核语音（实验，仅 Windows）。 */
  localBackend: 'torch' | 'gsv-cpp' | 'softvoice';
  /** 关闭流式输出（只在 PyTorch 档暴露）；默认 false。 */
  streamingOff: boolean;
  /** 是否显示引擎推荐行；默认 true，可在推荐行点「不再提醒」或到配置页恢复。 */
  recommendHints: boolean;
  /** 当前本地后端的实测性能窗口；只存内存，不写进 config.json。 */
  stats: {
    backend: 'torch' | 'gsv-cpp' | 'softvoice';
    samples: number;
    /** 至少多少句才下结论。 */
    needed: number;
    /** 按音频加权的 RTF；样本不足时为 null。 */
    rtf: number | null;
    /** 平均首包延迟（毫秒）；样本不足时为 null。 */
    firstMs: number | null;
    /** 窗口覆盖的音频总时长。 */
    windowAudioMs: number;
  };
  /** 引擎推荐（只是建议，不会自动切引擎）。 */
  recommend: {
    choice: RecommendChoice;
    source: 'prior' | 'measured';
    prior: 'gpu' | 'gsv' | 'cpu' | 'softvoice';
    /** CPU 且没有 gsv 时，界面额外提示云端可选。 */
    cloudHint: boolean;
    samples: number;
    needed: number;
    rtf: number | null;
    /** 本地引擎正在收集实测且样本还不够；界面显示「正在收集实测 n/N…」。 */
    collecting: boolean;
  };
  /** gsv.cpp 的目录、已有服务、设备与进程状态；不在该后端时也返回配置，便于面板切回。 */
  gsv: {
    dir: string;
    url: string;
    /** 配置里选中的设备值：vulkan（自动）/ vulkan:N / cpu。 */
    device: string;
    /** 本插件启动时实际传给 gsv_server 的设备值；外部服务或未运行时为 null。 */
    deviceActual: string | null;
    /** `gsv_server --list-devices` 枚举到的 Vulkan 设备（异步缓存）。 */
    devices: GsvDeviceInfo[];
    report: GsvReport | null;
    /** 一键包的下载/安装进度。 */
    job: JobState & { dir: string; bytes: number };
    server: GsvServerState & { warming: boolean; warmed: boolean };
    /** 配了自训练权重但 gsv.cpp 用不上（v1 明确忽略，按参考音频零样本合成）。 */
    trainedIgnored: boolean;
  };
  /** SoftVoice 的完整运行时、托管下载、worker 状态与音色包列表；不在该后端时也返回配置。 */
  softvoice: {
    /** 生效的运行时目录（用户目录优先，否则是托管目录；都没有为空）。 */
    dir: string;
    configuredDir: string;
    managedDir: string;
    runtime: SoftvoiceRuntimeReport | null;
    /** 托管完整运行时目录的探测结果（即使当前生效的是便携版也单独给出）。 */
    fullRuntime: SoftvoiceRuntimeReport | null;
    job: JobState & { dir: string; bytes: number };
    /** 可选下载的便携运行时（固定音色，仅内置音色；独立目录，可单独删除）。 */
    portable: {
      dir: string;
      runtime: SoftvoiceRuntimeReport | null;
      job: JobState & { dir: string; bytes: number };
    };
    server: SoftvoiceSnapshot & { warming: boolean; warmed: boolean };
    /** 配置里选中的音色 key（'' 以 builtin 表示）。 */
    voiceKey: string;
    activeVoiceKey: string;
    pendingVoiceKey: string | null;
    switching: boolean;
    /** 当前手动选中的 SoftVoice 情绪 id（自动模式或未选为空）。 */
    emotion: string;
    voices: SoftvoicePackMeta[];
    /** 随包内置的预设音色（dfy，中文参考；首次使用时落到 dataDir）。 */
    presets: SoftvoicePackMeta[];
    builtin: { key: 'builtin'; name: string };
    lastSwitchError: string | null;
    platformSupported: boolean;
    /** 当前平台的托管运行时下载是否可用（macOS 需 catalog 回填 macOS 整包后才为 true）。 */
    downloadPublished: boolean;
    /** 配置里选中的推理设备名（'' = 自动）。 */
    deviceSelected: string;
    /** worker 就绪后上报的实际推理设备名；未就绪为 null。 */
    deviceActual: string | null;
    /** 运行时枚举到的 Vulkan/Metal 设备（运行中来自 health，否则来自缓存/后台探测）。 */
    devices: SoftvoiceDeviceInfo[];
    /** 配置的语音语言是 SoftVoice 不支持的显式语言（yue）时给出；面板引擎区警告。 */
    languageUnsupported: SpeechLang | null;
  };
  /** 配置的语音语言仅在 SoftVoice 可用、当前本地引擎（PyTorch / gsv.cpp）不支持时给出；面板引擎区警告。 */
  languageUnsupported: SpeechLang | null;
  /** 当前休眠原因：闲置停服（idle）/ 可用内存低（low-memory）；未休眠为 null。 */
  sleepReason: 'idle' | 'low-memory' | null;
  /** 当前推理模型与所选音色权重需要的版本不一致；启动兜底与面板提示共用。 */
  mismatch?: { want: ModelVersion; current: ModelVersion };
  /** 一次操作回执（换音色自动对齐、保存了版本不一致的权重等）。 */
  notice?: PanelNotice;
  /** 云端配置与状态；密钥只给掩码，明文永远不出现在这里。 */
  cloud: {
    baseUrl: string;
    model: string;
    voiceId: string;
    /** 面板固定保存的云端表演指令（仅 Breeze Blue 发送）。 */
    instructions: string;
    voices: Array<{ id: string; name: string; official?: boolean; language?: string; personal?: boolean }>;
    /** true = 用户没维护清单，正在用内置默认（OpenAI 官方地址）。 */
    autoVoices: boolean;
    /** true = 生效音色是 OpenAI 官方音色，但接口不是 OpenAI（厂商很可能不认）。 */
    presetMismatch: boolean;
    keyMask: string;
    keySet: boolean;
    timeoutMs: number;
    ready: boolean;
    /** 生效的服务商 id（空配置按地址推断后的结果）。 */
    provider: string;
    /** 旧配置里存过「暂不开放」的厂商 id；非空时界面说明已回退到自定义。 */
    providerFallback: string;
    /** Azure 区域；其它厂商为空。 */
    region: string;
    /** MiniMax GroupId；其它厂商为空。 */
    groupId: string;
    /** 火山引擎应用 ID；其它厂商为空。 */
    appId: string;
    /** 火山引擎集群；其它厂商为空。 */
    cluster: string;
    /** 该厂商有没有「列出音色」端点。 */
    canListVoices: boolean;
  };
  /** 面板在哪个平台上；macOS 的档位说明与 Windows 不同（没有可下载的运行时包）。 */
  platform: NodeJS.Platform;
  tierSetting: GptSovitsConfigSection['tier'];
  tier: Tier;
  /** PyTorch 推理显卡显式选择与可选设备（按当前档位给 CUDA / ROCm 列表；CPU 档设备为空）。 */
  torchDevice: {
    selected: string;
    devices: Array<{ index: number; name: string; arch?: string }>;
  };
  cudaFound: boolean;
  /** AMD 显卡的探测结果；`supported` 时 `auto` 会走 ROCm 档。 */
  amd: AmdProbe;
  /** 没有 NVIDIA 时的显卡厂商；用来解释为什么用 CPU 档。 */
  gpu: GpuVendor | null;
  /** WMI 显卡探测状态；`failed` 时 `gpu: null` / `cudaFound: false` 只代表没查到，不能当成没有独显。 */
  gpuProbe: { status: 'ok' | 'failed'; error: string | null };
  version: ModelVersion;
  runtime: JobState & { dir: string; published: boolean; bytes: number; own: boolean };
  weights: JobState & { dir: string; bytes: number };
  /** 自备训练权重；`problem` 非空表示填了但用不上。 */
  trained: TrainedResult;
  server: ServerState & { warming: boolean; warmed: boolean };
  voice: { audio: string; text: string; preset: string | null; emotion: string } | null;
  /** 用户添加的自定义音色。 */
  voices: Array<{ id: string; name: string; audio: string; text: string; weights: CustomVoice['weights']; selected: boolean; emotionCount: number }>;
  /** 模型自主判断情绪：开启后手动选择失效，`sovits_speak` 多一个 `emotion` 参数。 */
  emotionAuto: boolean;
  /** 当前音色可用的情绪（预设只读 / 自定义可编辑）。 */
  emotions: EmotionView[];
  /** 当前音色占用的参考预算：基础 1 条 + 情绪；超过 limit 时面板提示 gsv 缓存风险。 */
  emotionBudget: { used: number; limit: number };
  queue: number;
  playing: boolean;
  lastError: string | null;
  /** 最近念出去的一句；`translated` 为真表示这是译文，与气泡不同。 */
  lastSpoken: { text: string; translated: boolean; at: string } | null;
  output: string[];
}

const readText = (file: string): string => readFileSync(file, 'utf8').trim();
