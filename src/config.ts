import type { ConfigGroup } from 'cortico/core/types.ts';
import { pick, type Language } from 'cortico/core/language.ts';
import type { CustomVoice, VoiceEmotion } from './custom-voice.ts';
import type { VoiceModelSetting } from './catalog.ts';
import { listedCloudProviders } from './cloud-providers.ts';
import type { AudioBackend } from './player.ts';
import type { Platform } from './platform.ts';
import type { RvcLinkConfig } from './rvc-link.ts';
import type { SpeechLang } from './synth.ts';
import { DEFAULT_PRESET } from './voices.ts';

export const GPT_SOVITS_ID = 'gpt-sovits';

/**
 * 推理档：`cuda` 要 NVIDIA 显卡，`rocm` 要 AMD 官方支持矩阵内的显卡，`cpu` 谁都能跑；
 * `auto` 按 nvidia-smi 与 AMD 型号决定（见 `gpu.ts` 的 `pickTier`）。
 */
export type TierSetting = 'auto' | 'cuda' | 'rocm' | 'cpu';
export type Tier = Exclude<TierSetting, 'auto'>;

/** config.json 的 `worlds.gpt-sovits` 段。 */
export interface GptSovitsConfigSection {
  enabled: boolean;
  tier: TierSetting;
  /**
   * 托管 PyTorch 运行时的进程显存上限（GB，0 = 不限）。v5turbo 的 s2 卷积在显存充裕时
   * 会申请十几 GB 的临时工作区；设个上限后 cuDNN 改用更小的算法，通常还更快。
   */
  maxVramGb: number;
  /**
   * 底模版本：`auto` 跟档位（显卡/ROCm 档 v5turbo、CPU 档 v2ProPlus）。
   * 显卡档可以显式选 `v2ProPlus`：两套底模音色不同，自备的 v2ProPlus LoRA 也只有这时才装得上。
   */
  voiceModel: VoiceModelSetting;
  /**
   * 自备的 GPT-SoVITS 根目录(含 `runtime/` 与 `api_v2.py`);填了就不下载运行时。
   * Windows 的 Python 在 `runtime/python.exe`，macOS 在 `runtime/bin/python3`（`python3 -m venv runtime` 的布局）。
   */
  runtimeDir: string;
  /** 已在运行的 GPT-SoVITS api_v2 地址;填了就不启动本机运行时，也不下载。 */
  serverUrl: string;
  /** World 启动时一并启动本机推理服务。 */
  autoStart: boolean;
  /**
   * 闲置这么多分钟就停掉本机推理服务，释放显存/内存；下一句自动重新加载。
   * `0` 为不停。只对本机服务生效，连已有服务时没有意义。
   */
  idleMinutes: number;
  /**
   * 系统可用内存低于此值（MiB）时，自动停掉本机推理服务（PyTorch / gsv.cpp / SoftVoice）释放资源；
   * 下一句按需重新拉起；`0` 为关闭（默认）。只对本机服务生效。
   */
  lowMemorySleepMiB: number;
  /**
   * 音色：`preset` 是预设 id / 自定义音色 id / 「＋新建」哨兵；
   * `name`、`audio`、`text` 是当前音色的参数——选自定义音色时镜像显示，改了直接保存回音色。
   */
  voice: { preset: string; name: string; audio: string; text: string; emotion: string };
  /** 用户添加的自定义音色：名称 + 参考音频 + 台本（必填），权重可选（成对）。 */
  voices: CustomVoice[];
  /**
   * 自定义音色的情绪参考：同一音色下换一套参考音频 + 台本。
   * 预设音色的情绪不在这里（随包静态表，见 voices.ts）。
   */
  emotions: VoiceEmotion[];
  /**
   * 模型自主判断情绪：开启后 `sovits_speak` 多一个 `emotion` 参数，由模型按句选；
   * 手动选择（`voice.emotion`）被忽略但不清空，关掉开关即恢复。
   */
  emotionAuto: boolean;
  /**
   * 自备训练权重：自己用 GPT-SoVITS 训出来的 s1(`.ckpt`)与 s2(`.pth`)。
   * 两个都填才生效；留空用内置底模。底模仍要装着——v5turbo 的 s2 训练产物是 LoRA 增量，加载时要先读底模。
   */
  weights: { gpt: string; sovits: string };
  /** 语速倍率，对应 api_v2 的 `speed_factor`。 */
  speed: number;
  /**
   * 合成语言，对应 api_v2 的 `text_lang`，同时决定 bot 怎么写台词：
   * `zh` 直接照读聊天文字；`en` / `ja` 先把聊天文字翻译成该语言再念；`auto` 跟随原文。
   */
  textLang: SpeechLang;
  /**
   * 翻译模型（OpenAI 兼容 `POST {endpoint}/chat/completions`）：`textLang` 选可翻译目标语言（en/ja/ko 及 SoftVoice 的 de/fr/es/it/ru/pt）时，
   * 先把文字整段翻译成该语言再送合成（切句由服务端的 `cut5` 在译文上做）。
   * 三项任一留空就不翻译、按原文合成；密钥写部署 `.env` 里的变量名，运行时经框架读取。
   */
  translateEndpoint: string;
  translateApiKeySecret: string;
  translateModel: string;
  /** 每句合成完另存一个 WAV，供其他程序（如 QQ 机器人）取用。 */
  saveAudio: boolean;
  /** 语音保存目录；空为 `<data>/gpt-sovits/out`。 */
  saveDir: string;
  /** 保存的语音保留多少小时；0 为一直留着。只清理本插件写出的 `line-*.wav`。 */
  saveKeepHours: number;
  /**
   * 把整句语音作为工具回执的附件交出去：其他插件（如 QQ）能用回执里的 `[blob …]` 句柄发送同一段音频。
   * 开启后 `sovits_speak` 要等整句合成完，气泡会比往常晚一点出现。
   */
  shareAudio: boolean;
  /** 本机外放；关掉后语音只合成、不在本机出声（适合语音只发给 QQ 的场景）。 */
  playLocally: boolean;
  /**
   * 对其他插件开放本地 HTTP 语音接口：QQ 插件（cortico-world-qq-final 等）把「语音模型网址」指过来，
   * 就能用本插件的声音合成并发到 QQ。只监听 127.0.0.1。
   */
  httpApi: boolean;
  /** HTTP 语音接口的端口；默认 9880。改端口会立即重绑。 */
  httpPort: number;
  /** HTTP 语音接口的访问令牌；留空不校验（接口只监听回环地址）。 */
  httpToken: string;
  /** 由对方插件自己合成语音的渠道（旧 QQ 插件 / NapCat）：开启后提示词让 bot 走 qq_send 时不要调用 sovits_speak。 */
  channelVoice: boolean;
  /**
   * QQ Bot 插件（cortico-world-qqbot）语音条：提示词规定「静音合成 → 把 [blob …] 句柄交给
   * qqbot_send_message 的 voice」。与 channelVoice 可以同时开，两条规则按回复工具名分开。
   */
  qqbotVoice: boolean;
  /**
   * 唱歌插件（DiffSinger）地址：QQ 的语音通道里，正文以 `【唱】` 开头的句子会转给这里唱。
   * 留空则不转，带标记的正文按普通台词念出来。默认指向唱歌插件 9882。
   */
  singUrl: string;
  /**
   * 出口变声：合成完交给本地 RVC 插件（cortico-world-rvc-for-coopanion）再过一遍。
   * 只影响交给其他插件的音频（HTTP 接口），本机外放不变；RVC 不可用/超时/报错时原样返回原音频。
   */
  rvc: RvcLinkConfig;
  /**
   * 采样种子，对应 api_v2 的 `seed`。`-1` 每次重新采样（同一句每次都不一样），
   * `0` 及以上固定种子（同一句、同一进程内逐字节可复现）。
   */
  seed: number;
  /** 输出音量，0–1。 */
  volume: number;
  /** 输出设备名;空为系统默认设备。 */
  outputDevice: string;
  /** 本机播放走哪套 Windows 音频接口；`auto` 先 WASAPI、失败退 DirectSound。 */
  audioBackend: AudioBackend;
  /**
   * 播放预缓冲比例（0–0.62）。实测本机生成慢于播放（RTF>1）时，先攒够本句预计时长的这个比例
   * 再开播，用来抹平 CPU / 核显档「一顿一顿」；0 为关闭，保持「第一块就播」的旧行为。
   */
  playbackLead: number;
  /** 内部标记：用户在面板/配置里显式设过 playbackLead（含设成 0）；不暴露在配置 schema 里。 */
  playbackLeadSet?: boolean;
  /**
   * 统一播放策略（本地流式引擎 PyTorch / gsv.cpp / SoftVoice）：
   * `auto` 沿用各引擎默认；`continuous` 优先连续（先攒缓冲再开播）；`early` 优先开口（首块即播）。
   * 整句返回场景（云端、PyTorch 关闭流式/ROCm、系统播放器）自动等同整句缓冲，策略不生效。
   */
  playbackMode: PlaybackMode;
  /**
   * 关闭 PyTorch 的流式输出：开启后 `streaming_mode` 用 0，整句合成完才开播，
   * 首音会推迟。只在本地 PyTorch 后端生效（面板也只在该档暴露）；默认关闭，保持首块就播。
   */
  streamingOff: boolean;
  /**
   * 是否显示引擎推荐行（默认开启）。在推荐行旁点「不再提醒」会写 false；
   * 想恢复时到配置页重新打开即可。
   */
  recommendHints: boolean;
  /**
   * gsv.cpp 的播放预缓冲（毫秒，0–2000）：流式响应按片段成块到达，先攒够这么多音频
   * 再开播，抹平段间空档；0 为第一块就播。只对 gsv.cpp 生效。
   */
  gsvLeadMs: number;
  /** 发给模型的环境提示词语言。 */
  promptLanguage: 'zh' | 'en';
  /**
   * 合成引擎：`local` 走本机 GPT-SoVITS；`cloud` 走 OpenAI 兼容的 `/audio/speech`；
   * `none` 是显式「不启用」——不启动本地运行时、不发云端请求，合成按不可用处理。
   * 手动切换——云端模式不加载运行时/权重，也不影响本地音色与权重配置。
   * 空串 = 新装还没选（面板只显示选择提示）；此时合成按本地走，与旧版默认一致（不影响老配置）。
   */
  ttsEngine: '' | 'none' | 'local' | 'cloud';
  /**
   * 本地后端：`torch` = 原 GPT-SoVITS；`gsv-cpp` = ggml/Vulkan 加速版（实验性）；
   * `softvoice` = 轻核语音 Qwen3-TTS 引擎（实验性；Windows + Vulkan / macOS Apple Silicon + Metal）。
   * 只在 `ttsEngine` 为 local 时生效；云端与 PyTorch 链路都不受影响。
   */
  localBackend: 'torch' | 'gsv-cpp' | 'softvoice';
  /** gsv.cpp 一键包解压目录；填了才由插件启动。 */
  gsvCppDir: string;
  /** 已在运行的 gsv_server 地址；填了就不启动本地进程。 */
  gsvCppUrl: string;
  /** gsv.cpp 推理设备：vulkan（自动）/ vulkan:N（指定 GPU 索引）/ cpu（很慢）。 */
  gsvCppDevice: string;
  /** PyTorch 显卡选择：'' = 自动；数字字符串 = 指定 GPU 索引（CUDA 设 CUDA_VISIBLE_DEVICES，ROCm 设 HIP_VISIBLE_DEVICES）。 */
  torchDevice: string;
  /**
   * SoftVoice 完整运行时目录（须含 native-runtime.json 且无 speechOnly）。
   * 留空 = 使用插件托管的完整运行时（若已下载安装）；填了就只读使用该目录，不往里面写文件。
   */
  softvoiceDir: string;
  /** SoftVoice 推理设备名称：'' = 自动（核显优先）；填了则传给 worker --device，找不到会明确报错。 */
  softvoiceDevice: string;
  /** SoftVoice 音色包 key：`''` = 内置 soft-child-design-2；否则为 dataDir 下的包目录 key。面板管理。 */
  softvoiceVoiceId: string;
  /**
   * P1 baseline 默认 0 / false / false；P2 A/B 验收后再把默认值切到附录 A 的 8 / true / true。
   * 低延迟三项只对 worker 生效，改动会触发 worker 重载。
   */
  softvoiceRefPadFrames: number;
  softvoiceFlashAttention: boolean;
  softvoiceCache: boolean;
  /** 起播 gate 档位（P1 只存配置，worker 尚未启用 gate）。 */
  softvoiceGateMode: 'fast' | 'stable';
  /** 开头静音保留预卷（毫秒，0–40；P1 只存配置，worker 尚未启用裁剪）。 */
  softvoiceHeadTrimMs: number;
  /** 云端基址（到 `/v1` 这一层；也可以直接写到 `/audio/speech`）。 */
  cloudBaseUrl: string;
  /**
   * 云端语音服务商 id（`custom` / `openai` / `breeze` / `azure` / `minimax` / `elevenlabs`）。
   * 空串 = 按地址推断（Breeze / OpenAI / 自定义），老配置升级后行为不变。
   */
  cloudProvider: string;
  /** Azure 区域（如 `eastus`）；只有 Azure 用。 */
  cloudRegion: string;
  /** MiniMax 的 GroupId（可选）；留空就不拼在地址上。 */
  cloudGroupId: string;
  /** 火山引擎的应用 ID（app.appid）。 */
  cloudAppId: string;
  /** 火山引擎的集群，默认 volcano_tts。 */
  cloudCluster: string;
  /** 云端的模型名（OpenAI 兼容接口的 `model`）。 */
  cloudModel: string;
  /** 当前选中的云端音色 id。 */
  cloudVoiceId: string;
  /** 云端表演指令（Breeze Blue 的 instructions 字段）；留空就不发送，bot 可用 sovits_speak 的 instruction 临时覆盖。 */
  cloudInstructions: string;
  /** 面板里维护的云端音色清单（id + 显示名），只给下拉用；留空时 OpenAI 官方地址自动用内置默认。 */
  cloudVoices: Array<{ id: string; name: string; official?: boolean; language?: string; personal?: boolean }>;
  /** 云端密钥的掩码（展示用；明文只以 AES-GCM 密文存在数据目录）。 */
  cloudKeyMask: string;
  /** 云端请求超时（毫秒）。 */
  cloudTimeoutMs: number;
}

export const SPEED_MIN = .6, SPEED_MAX = 1.6;

/** RVC 插件默认监听的本机地址；超时下限给足一次热态转换（0.3–2 秒）。 */
export const RVC_DEFAULT_ENDPOINT = 'http://127.0.0.1:9881';
/** 唱歌插件默认监听的本机地址；配了别的端口就跟着改。 */
export const SING_DEFAULT_ENDPOINT = 'http://127.0.0.1:9882';
export const RVC_TIMEOUT_MIN = 500, RVC_TIMEOUT_MAX = 60_000;
export const RVC_INDEX_MIN = 0, RVC_INDEX_MAX = 1;
export const RVC_PROTECT_MIN = 0, RVC_PROTECT_MAX = 0.5;

/** api_v2 只接受这个长度区间的参考音频,超出会直接回 400。 */
export const REF_MIN_SECONDS = 3, REF_MAX_SECONDS = 10;

/** `seed = -1` 表示每次重新采样(api_v2 的默认值);其余值固定种子。 */
export const SEED_RANDOM = -1;

/** 播放预缓冲比例的上限：再高首声延迟就盖过收益了，也能压在 3 秒回执等待之下。 */
export const PLAYBACK_LEAD_MAX = .62;

/** gsv 播放预缓冲：默认 800ms，最多 2 秒；再高首声就太晚了。 */
export const GSV_LEAD_DEFAULT_MS = 800;
export const GSV_LEAD_MAX_MS = 2000;

/** SoftVoice 低延迟参数范围；P1 阶段默认值保持 baseline（0 / false / false）。 */
export const SOFTVOICE_PAD_MIN = 0;
export const SOFTVOICE_PAD_MAX = 16;
export const SOFTVOICE_PAD_DEFAULT = 8;
export const SOFTVOICE_HEAD_TRIM_MIN = 0;
export const SOFTVOICE_HEAD_TRIM_MAX = 40;
export const SOFTVOICE_HEAD_TRIM_DEFAULT = 8;
export const SOFTVOICE_GATE_VALUES = ['fast', 'stable'] as const;

/**
 * 托管 PyTorch 运行时的默认显存上限（GB）。10 GB 及以下的卡等于不限；
 * 大显存卡默认留出余量，避免 v5turbo 卷积一次性把整卡工作区吃满。
 * 10 GB 来自 4090 实测：比 12 GB 更保守，速度几乎一样。
 */
export const VRAM_CAP_DEFAULT_GB = 10;
export const VRAM_CAP_MAX_GB = 64;

export const GPT_SOVITS_DEFAULTS: GptSovitsConfigSection = {
  enabled: false,
  tier: 'auto',
  maxVramGb: VRAM_CAP_DEFAULT_GB,
  voiceModel: 'auto',
  runtimeDir: '',
  serverUrl: '',
  autoStart: true,
  idleMinutes: 0,
  lowMemorySleepMiB: 0,
  voice: { preset: DEFAULT_PRESET, name: '', audio: '', text: '', emotion: '' },
  voices: [],
  emotions: [],
  emotionAuto: false,
  weights: { gpt: '', sovits: '' },
  speed: 1,
  textLang: 'zh',
  translateEndpoint: '',
  translateApiKeySecret: '',
  translateModel: '',
  saveAudio: false,
  saveDir: '',
  saveKeepHours: 0,
  shareAudio: false,
  playLocally: true,
  httpApi: false,
  httpPort: 9880,
  httpToken: '',
  channelVoice: false,
  qqbotVoice: false,
  singUrl: SING_DEFAULT_ENDPOINT,
  rvc: { enabled: false, endpoint: RVC_DEFAULT_ENDPOINT, token: '', timeoutMs: 8000, pitch: 0, indexRate: 0.3, protect: 0.33 },
  seed: SEED_RANDOM,
  volume: 1,
  outputDevice: '',
  audioBackend: 'auto',
  playbackLead: 0,
  playbackMode: 'auto',
  streamingOff: false,
  recommendHints: true,
  gsvLeadMs: GSV_LEAD_DEFAULT_MS,
  promptLanguage: 'zh',
  ttsEngine: '',
  localBackend: 'torch',
  gsvCppDir: '',
  gsvCppUrl: '',
  gsvCppDevice: 'vulkan',
  torchDevice: '',
  softvoiceDir: '',
  softvoiceDevice: '',
  softvoiceVoiceId: '',
  softvoiceRefPadFrames: SOFTVOICE_PAD_DEFAULT,
  softvoiceFlashAttention: true,
  softvoiceCache: true,
  softvoiceGateMode: 'fast',
  softvoiceHeadTrimMs: SOFTVOICE_HEAD_TRIM_DEFAULT,
  cloudBaseUrl: 'https://api.openai.com/v1',
  cloudProvider: '',
  cloudRegion: 'eastus',
  cloudGroupId: '',
  cloudAppId: '',
  cloudCluster: 'volcano_tts',
  cloudModel: 'tts-1',
  cloudVoiceId: '',
  cloudInstructions: '',
  cloudVoices: [],
  cloudKeyMask: '',
  cloudTimeoutMs: 60_000,
};

const K = `worlds.${GPT_SOVITS_ID}`;

/** `x-options` 的选项源，由定义的 `configOptions` 给出。 */
export const TIER_OPTIONS = `${GPT_SOVITS_ID}:tier`;
export const MODEL_VERSION_OPTIONS = `${GPT_SOVITS_ID}:model-version`;
/** 模型版本的可选值；schema 的 enum 与下拉选项共用，避免两处漂移。 */
export const MODEL_VERSION_VALUES = ['auto', 'v5turbo', 'v2ProPlus'] as const;
export const DEVICE_OPTIONS = `${GPT_SOVITS_ID}:output-device`;
export const SOFTVOICE_DEVICE_OPTIONS = `${GPT_SOVITS_ID}:softvoice-device`;
export const GSV_DEVICE_OPTIONS = `${GPT_SOVITS_ID}:gsv-device`;
export const TORCH_DEVICE_OPTIONS = `${GPT_SOVITS_ID}:torch-device`;
export const AUDIO_BACKEND_OPTIONS = `${GPT_SOVITS_ID}:audio-backend`;
/** 音频后端的可选值；schema 的 enum 与下拉共用。 */
export const AUDIO_BACKEND_VALUES = ['auto', 'wasapi', 'directsound', 'system'] as const;
export const PLAYBACK_MODE_OPTIONS = `${GPT_SOVITS_ID}:playback-mode`;
export const PLAYBACK_MODE_VALUES = ['auto', 'continuous', 'early'] as const;
export type PlaybackMode = (typeof PLAYBACK_MODE_VALUES)[number];
export function normalizePlaybackMode(value: unknown): PlaybackMode {
  return value === 'continuous' ? 'continuous' : value === 'early' ? 'early' : 'auto';
}
export function playbackModeOptions(language: Language): Array<{ value: string; label: string }> {
  const t = pick(language, TEXT).playbackMode;
  return [
    { value: 'auto', label: t.auto },
    { value: 'continuous', label: t.continuous },
    { value: 'early', label: t.early },
  ];
}
export const PROMPT_LANGUAGE_OPTIONS = `${GPT_SOVITS_ID}:prompt-language`;
export const TEXT_LANGUAGE_OPTIONS = `${GPT_SOVITS_ID}:text-language`;
export const VOICE_OPTIONS = `${GPT_SOVITS_ID}:voice`;
export const LOCAL_BACKEND_OPTIONS = `${GPT_SOVITS_ID}:local-backend`;
/** 本地后端的可选值；schema 的 enum 与下拉共用。 */
export const LOCAL_BACKEND_VALUES = ['torch', 'gsv-cpp', 'softvoice'] as const;

/** 老配置或手填值归一：认不出的一律按 PyTorch，不让一个错值把本地服务卡死。 */
export function normalizeLocalBackend(value: unknown): 'torch' | 'gsv-cpp' | 'softvoice' {
  return value === 'gsv-cpp' ? 'gsv-cpp' : value === 'softvoice' ? 'softvoice' : 'torch';
}

/** SoftVoice 帧数/头裁/ gate 的配置归一；非法值回落默认（P1 baseline 默认值）。 */
export function normalizeSoftvoicePad(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return SOFTVOICE_PAD_DEFAULT;
  return Math.min(SOFTVOICE_PAD_MAX, Math.max(SOFTVOICE_PAD_MIN, Math.round(n)));
}

export function normalizeSoftvoiceHeadTrim(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return SOFTVOICE_HEAD_TRIM_DEFAULT;
  return Math.min(SOFTVOICE_HEAD_TRIM_MAX, Math.max(SOFTVOICE_HEAD_TRIM_MIN, Math.round(n)));
}

export function normalizeSoftvoiceGate(value: unknown): 'fast' | 'stable' {
  return value === 'stable' ? 'stable' : 'fast';
}

const TEXT = {
  zh: {
    title: '大肥鱼语音全能包',
    groupVoice: { title: '音色与台词', description: '选音色、配参考音频与自备权重，以及这句台词怎么说（语言、语速、种子）。' },
    groupOutput: { title: '输出与保存', description: '声音从哪出、要不要在本机外放、要不要落盘保存。' },
    groupLink: { title: '与其他插件联动', description: '把语音交给 QQ 等插件：旧 QQ 插件（cortico-world-qq-final / NapCat）用本地语音接口，QQ Bot 插件（cortico-world-qqbot）用音频句柄，最老的 QQ 插件（cortico-world-qq）也吃句柄。可按插件分别开启，互不冲突。' },
    groupService: { title: '推理服务', description: '推理档、随程序自启、闲置停服，以及改用自备运行时目录或已有服务。' },
    preset: { title: '音色', description: '预设或已保存的音色（音色名后 ✓ 表示已配置完整）。添加、改名、换音频/权重都在「音色」页里做。' },
    engine: { title: '语音引擎', description: '本地 = 本机 GPT-SoVITS（底模/权重/音色都只在这边生效）；本地还可选 gsv.cpp 加速（实验，仅 V5）或 SoftVoice 轻核语音（实验，Windows + Vulkan / macOS Apple Silicon + Metal）；云端 = OpenAI 兼容的 /audio/speech，不占显卡；不启用 = 关闭本插件语音（不启动本地运行时，也不发云端请求）。手动切换；云端模式不需要装运行时。主入口在「语音」页顶部的下拉；未选择时按本地合成。' },
    localBackend: {
      title: '本机推理后端',
      torch: 'PyTorch（功能最全）',
      gsvcpp: 'gsv.cpp（V5 约 3 倍速，实验）',
      softvoice: 'SoftVoice（首包最快、低显存，实验，Win+Vulkan / Mac Metal）',
      description: 'PyTorch 支持 v1~v5、训练、ASR 与降噪；gsv.cpp 基于 ggml/Vulkan，只做 V5 推理，速度快约 3 倍，适合低配或没有 NVIDIA 显卡的机器；SoftVoice 基于 Qwen3-TTS Q8 + Vulkan/Metal，支持零样本音色包（不训练模型）：Windows 10/11 x64 + Vulkan，或 macOS Apple Silicon（M1+）配自备 Metal 运行时。选 gsv.cpp / SoftVoice 后，「语音」页会显示各自的目录、状态与启动按钮。',
    },
    gsvCppDir: { title: 'gsv.cpp 目录', description: '已解压的 gsv.cpp 一键包目录（含 gsv_server、models 与文本前端）。建议使用纯英文/ASCII 路径，含中文时面板会给出全局提示。填了由插件启动；也可以改用下面的已有服务地址。' },
    gsvCppUrl: { title: '已有的 gsv.cpp 服务地址', description: '已经自己启动了 gsv_server 时填这里（如 http://127.0.0.1:9880），插件只连接、不再启动进程。' },
    gsvCppDevice: { title: 'gsv.cpp 推理设备', vulkan: 'Vulkan（自动）', cpu: 'CPU（很慢）', description: '有 Vulkan 1.2 驱动就选 Vulkan（自动由 gsv.cpp 选卡）；多显卡机器可选具体 GPU 索引（vulkan:N，传给 gsv_server --device），列表来自 gsv_server --list-devices；老显卡或核显跑不起来时可切 CPU 兜底（约为实时的十分之一，不建议日常使用）。改后重启 gsv.cpp 生效。' },
    torchDevice: { title: 'PyTorch 推理显卡', description: '仅在 PyTorch 显卡档（CUDA / ROCm）生效：自动 = CUDA 用默认卡、ROCm 按架构自动匹配；也可显式选择 GPU 索引（CUDA 设 CUDA_VISIBLE_DEVICES，ROCm 设 HIP_VISIBLE_DEVICES）。CPU 档不使用此设置；改后重启推理服务生效。' },
    softvoiceDir: { title: 'SoftVoice 完整运行时目录', description: '完整运行时根目录（含 native-runtime.json、推理动态库（Windows 的 DLL / macOS 的 libqwen.dylib）、Python 与完整 Q8 模型，不能是固定音色简装便携包；Windows 路径必须是纯英文/ASCII）。Windows 留空则使用插件下载安装的托管运行时；macOS Apple Silicon 在托管包发布后可一键下载，也可自备目录；填了就只读使用该目录。' },
    softvoiceDevice: { title: 'SoftVoice 推理设备', description: '自动 = 默认优先核显（没有核显时取第一个 Vulkan/Metal 设备）；也可显式选择设备名（传给 worker --device，找不到或重名会明确报错，不回退）。列表来自运行时枚举的 Vulkan/Metal 设备；改后自动重载 SoftVoice worker。' },
    softvoiceRefPadFrames: { title: 'SoftVoice 参考尾垫帧数', description: '对参考 codes 尾部重复最后一帧的帧数（0–16，默认 8；内置 55 帧→63 帧，0 即 baseline）。修改后自动重载 worker。' },
    softvoiceFlashAttention: { title: 'SoftVoice Flash Attention', description: '开启后原生推理使用 Flash Attention（默认开启，false 回到 baseline）。若驱动/模型不支持会明确启动失败并提示关闭此项，不静默降级。' },
    softvoiceCache: { title: 'SoftVoice 整句缓存', description: '同一音色下重复句子的内存缓存（上限 8 MiB，默认开启）；缓存命中不记入 RTF，切换音色/停止 worker 会清空。' },
    softvoiceGateMode: { title: 'SoftVoice 起播 gate', fast: 'fast（默认）', stable: 'stable（更稳，起音更晚）', description: '起播 gate：fast 或 stable（默认 fast）；stable 抗欠载更稳但起音更晚。修改后自动重载 worker。' },
    softvoiceHeadTrimMs: { title: 'SoftVoice 开头静音保留（毫秒）', description: '开头静音预卷保留时长（0–40 ms，默认 8 ms；0 不保留）。修改后自动重载 worker。' },
    cloudBase: { title: '云端地址', description: 'OpenAI 兼容接口的基址，填到 /v1 这一层（如 https://api.openai.com/v1）；也可以直接填完整的 …/audio/speech。Azure 用下面的区域拼主机，不用这一栏。' },
    cloudProvider: { title: '云端语音服务商', description: '「音色」页云端卡顶部选中哪家，就按哪家的默认地址、字段、鉴权与请求体发送。选「自定义（OpenAI 兼容）」保持原行为；认不出的服务或老配置也按它处理。' },
    cloudRegion: { title: 'Azure 区域', description: '只给 Azure 用，如 eastus、eastasia；决定 https://{区域}.tts.speech.microsoft.com。' },
    cloudGroupId: { title: 'MiniMax Group ID', description: '只给 MiniMax 用，部分账号需要；留空就不拼在地址上。' },
    cloudAppId: { title: '火山引擎应用 ID', description: '只给火山引擎用，控制台里的 appid。' },
    cloudCluster: { title: '火山引擎集群', description: '只给火山引擎用，默认 volcano_tts；控制台给了别的集群名就照填。' },
    cloudModel: { title: '云端模型', description: '请求里的 model，例如 tts-1、FunAudioLLM/CosyVoice2-0.5B（按厂商文档填）；Breeze Blue 可填 breeze-tts-2、breeze-tts-2.6（仅中/英）或 breeze-tts-2-multilingual，留空由服务商自动选。' },
    cloudVoice: { title: '云端音色', description: '当前选中的云端音色 id（厂商的 voice 名，如 alloy、female-shaonv）。在「音色」页的云端分组里维护列表；地址是 OpenAI 官方且清单留空时，会自动用内置的 6 个默认音色。' },
    cloudInstructions: { title: '云端表演指令（Breeze Blue）', description: '作为 instructions 字段发给 Breeze Blue，控制语气、情绪和表演方式；建议与台词同语言写，最多 1000 字。留空就不发送。bot 调 sovits_speak 时传 instruction 可临时覆盖这一句；其他云端厂商暂不生效。' },
    cloudTimeout: { title: '云端超时（毫秒）', description: '单句合成最多等多久；超过就报超时，不会自动重试。' },
    audio: { title: '参考音频', description: '3–10 秒的 WAV。这里是当前音色的参考音频，与「音色」页同步。' },
    text: { title: '参考音频的台本', description: '参考音频里说的话，要逐字一致。' },
    gptWeights: { title: '自备 GPT 权重', description: '自己训的 s1 权重(.ckpt)。与下面的 SoVITS 权重一起填才生效；都留空就用内置底模。选自定义音色时，这里改的是该音色自带的权重。' },
    sovitsWeights: { title: '自备 SoVITS 权重', description: '自己训的 s2 权重(.pth)，版本要和「模型版本」一致（V5 turbo 的 LoRA 头是 08，V2 Pro Plus 是 06）。服务在跑时改这两项会就地换权重，不用重启。' },
    voiceModel: { title: '模型版本', auto: '跟随推理档', v5turbo: 'V5 turbo（快）', v2ProPlus: 'V2 Pro Plus（另一套底模，稍慢）', description: '用哪套底模。跟随推理档时：显卡 / ROCm 档用 V5 turbo，CPU 档用 V2 Pro Plus。显卡档也可以手动选 V2 Pro Plus（例如要加载自训的 LoRA）；本机 RTX 5070 Ti 实测同一句 30 字：显卡档 V5 turbo 约 1.7 s、V2 Pro Plus 约 1.9 s（只差约一成），CPU 档 V2 Pro Plus 约 7.7 s。首次切到 V2 Pro Plus 可能多下约 300 MB 权重（取决于已下载的版本）。CPU 档只能选 V2 Pro Plus：V5 turbo 没在 CPU 上验证过，社区反馈是慢到不可用，代码里直接挡掉。修改后推理服务会重启一次。' },
    tier: { title: '推理档', auto: '自动', cuda: '显卡(NVIDIA)', rocm: '显卡(AMD ROCm)', cpu: 'CPU', description: '自动：检测到 NVIDIA 显卡用显卡档；没有 NVIDIA 但有官方支持的 AMD 显卡（RX 9070 XT / 9070 GRE / 9070、AI PRO R9700、RX 9060 XT、RX 7900 XTX / 7900 XT / 7900 GRE、PRO W7900 / W7800、RX 7800 XT / 7700 XT / 7700、PRO W7700）就用 ROCm 档；其余用 CPU 档。AMD 需要 Windows 11、Adrenalin 26.2.2 或更新，且系统开启长路径（安装前会检查，不会自己改系统）。Intel 显卡与不在列表里的 AMD 显卡只能用 CPU 档。显卡档常驻约 2–3 GB 显存（按需加载后约 1.5–2.5 GB），但 V5 turbo 的卷积瞬时工作区在显存充裕时可能涨到十几 GB；可用下面的「显存上限」压住。ROCm 档约 2 GB 显存；CPU 档约 4–6 GB 内存。macOS 只能走 CPU 档，运行时与权重都要自备（见 README 的 macOS 一节）。修改后重启推理服务生效。' },
    maxVramGb: { title: '显存上限（GB，0 为不限）', description: '只对托管 PyTorch 运行时生效：给推理进程设一个显存上限，默认 10。V5 turbo 在显存充裕时会申请十几 GB 的卷积临时工作区；10 GB 及以下的卡等于不限，大显存卡留出余量、不会把整卡顶满。实测 10 GB 与 12 GB 速度几乎一样但更保守；长句或 V2 Pro Plus OOM 时再往上加。0 为不限。改完重启推理服务生效。' },
    speed: { title: '语速', description: '1 为原速。' },
    textLang: {
      title: '语音语言',
      description: '与界面语言无关。中文 / 粤语：直接照读聊天框里的这句文字（粤语需要模型在台词里写粤语口语）；English / 日本語 / 한국어 / Deutsch / Français / Español / Italiano / Русский / Português：先把聊天文字翻译成该语言再念（气泡文字不变）；跟随原文：不翻译，按每行的字符判断语言（粤语特征字→粤语、纯汉字→中文、纯假名→日语、韩文→韩语、纯英文→英文）；假名与汉字混排、或谚文与汉字/假名混排的句子原样交给运行时按语言段切分、一次合成。SoftVoice（轻核语音）支持 10 种语音语言：中文、英语、日语、韩语、德语、法语、西班牙语、意大利语、俄语、葡萄牙语（zh/en/ja/ko/de/fr/es/it/ru/pt），其中德语/法语/西班牙语/意大利语/俄语/葡萄牙语仅显式选择时生效、不参与「跟随原文」的逐段判断；选这些语言时由插件翻译（拉丁语系原文默认已是目标语言、不重复翻译），未配翻译模型或失败时按原文语言朗读。粤语（yue）仍不支持。PyTorch / gsv.cpp / 云端仍只支持 auto/zh/yue/en/ja（及单句 ko），de/fr/es/it/ru/pt 仅 SoftVoice 可用。',
      auto: '跟随原文（不翻译）', zh: '中文（直接照读）', yue: '粤语（直接照读）', en: 'English（先翻译）', ja: '日本語（先翻译）',
      ko: '한국어（先翻译）', de: 'Deutsch（先翻译）', fr: 'Français（先翻译）', es: 'Español（先翻译）', it: 'Italiano（先翻译）', ru: 'Русский（先翻译）', pt: 'Português（先翻译）',
    },
    translateEndpoint: { title: '翻译模型地址', description: 'OpenAI 兼容接口的基址（如 https://api.deepseek.com/v1）。语音语言选「先翻译」时，聊天文字会先译成目标语言再念；留空则按原文念。' },
    translateApiKeySecret: { title: '翻译模型密钥变量名', description: '部署 .env 里的变量名（如 DEEPSEEK_API_KEY），不是密钥本身；留空表示接口不需要鉴权。' },
    translateModel: { title: '翻译模型名称', description: '如 deepseek-chat。地址、变量名、模型名凑齐才启用翻译。' },
    saveAudio: { title: '把语音保存成文件', description: '每句合成完另存一个 WAV，方便交给其他程序（如 QQ 机器人）发送。' },
    saveDir: { title: '语音保存目录', description: '留空为插件数据目录下的 gpt-sovits\\out。' },
    saveKeepHours: { title: '语音文件保留时长（小时）', description: '只清理本插件写出的 line-*.wav，别的文件不动；保存新语音时顺手清理过期的。0 为一直留着。' },
    shareAudio: { title: '把整句语音交给其他插件', description: '合成完把这一句的音频作为回执附件交出去：QQ 等插件可以用回执里的 [blob …] 句柄发送同一段音频（QQ Bot 插件的 qqbot_send_message 就是把它填进 voice），不必再读文件。代价是这句台词要等整句合成完才回执，气泡比往常晚一点出现。' },
    playLocally: { title: '本机外放', description: '关掉后语音不在本机出声，只合成——语音只发给 QQ 等渠道时用它。桌宠气泡不受影响；某一句想临时不播，让 bot 调 sovits_speak 时带 silent 参数即可。' },
    httpApi: { title: '开放本机语音接口', description: '给任何会自己合成语音的插件取音频用：对方把「语音模型网址」填成本机地址（默认 http://127.0.0.1:9880）就能用这个声音合成。只监听 127.0.0.1，可选令牌；开关与端口改动即时生效，端口被占用时面板会说明原因并等你换一个。QQ 插件只是其中一个使用者：QQ Bot 插件（cortico-world-qqbot）不吃这个地址，给 qqbot 发语音请开下面的「QQ 机器人语音条」。' },
    httpPort: { title: '语音接口端口', description: '默认 9880。与别的程序（包括本插件自己的推理服务，api_v2 也默认 9880）冲突时换成 9883 之类没被占用的端口，改完立即重试。' },
    httpToken: { title: '语音接口令牌', description: '留空不校验（接口只监听本机回环地址）。填了以后对方请求要带 Authorization: Bearer 或 ?token=；改动即时生效（接口会重绑一次）。' },
    channelVoice: { title: '其他渠道的语音交给对方插件', description: '给会自己合成语音的旧 QQ 插件（cortico-world-qq-final / NapCat）用：开启后提示词会告诉 bot，走 qq_send 回复时不要调用 sovits_speak，要发语音就传 voice=true，由对方通过本机语音接口合成。需要同时开「本机语音接口」。QQ Bot 插件（cortico-world-qqbot）不适用这一条，用下面的「QQ 机器人语音条」。' },
    qqbotVoice: { title: 'QQ 机器人语音条', description: '给 QQ Bot 插件（cortico-world-qqbot）用：开启后提示词会告诉 bot，走 qqbot_send_message 发语音时先调 sovits_speak 带 silent: true 静音合成，再把回执里的 [blob …] 句柄填进 voice，文字与语音条在同一条消息里发出，本机不出声。需要 FFmpeg（QQ Bot 插件侧用它把 WAV 转成 SILK），语音只在私聊与群可用、频道只收图片。它和上面的「其他渠道的语音交给对方插件」可以同时开，两边按回复工具分开。' },
    singUrl: { title: '唱歌插件地址', description: 'DiffSinger 唱歌插件（cortico-world-singer-for-coopanion）的地址，默认 http://127.0.0.1:9882。QQ 的语音通道里正文以「【唱】」开头的句子会转给它唱出来；留空则不转，带标记的正文按普通台词念。唱不出来（插件没装、引擎没就绪）时也会自动退回普通语音，不影响正常语音回复。' },
    // 通用输出端口已移除（0.8.8）；旧配置里的 pushEnabled / pushUrl / pushToken 静默忽略。

    rvcEnabled: { title: '出口变声（RVC）', description: '合成完把音频交给本机 RVC 插件再过一遍，再交出去。只影响给其他插件的音频；RVC 没开、超时或报错时原样返回，不会断链路。' },
    rvcEndpoint: { title: 'RVC 端点', description: '默认 http://127.0.0.1:9881，即 cortico-world-rvc-for-coopanion 的本机接口。' },
    rvcToken: { title: 'RVC 接口令牌', description: 'RVC 插件配了接口令牌时填同一个值；留空表示对方不校验。' },
    rvcTimeoutMs: { title: 'RVC 超时（毫秒）', description: '单次变声的上限，默认 8000。超时就放弃这一次变声，原音频照常返回。' },
    rvcPitch: { title: 'RVC 变调（半音）', description: '0 为原调；男声转女声一般 +12 左右。' },
    rvcIndexRate: { title: 'RVC 索引率', description: '0..1，越高越贴近音色、但可能带出素材口音。' },
    rvcProtect: { title: 'RVC 保护清辅音', description: '0..0.5，防止换声后齿音、吸气声被抹掉。' },
    seed: { title: '采样种子', description: '-1 每次重新采样（同一句每次听起来都不同）；填 0 或正整数可固定，同一句每次逐字节一致。' },
    volume: { title: '音量' },
    outputDevice: { title: '输出设备', description: '留空跟随 Windows 当前默认输出设备，插拔耳机或蓝牙重连后自动切换；填设备名则固定使用它。', system: '系统默认' },
    audioBackend: { title: '音频后端', auto: '自动（WASAPI 优先）', wasapi: 'WASAPI', directsound: 'DirectSound', system: '系统播放器（安全模式）', description: '本机播放用哪套音频接口。自动先用 WASAPI，枚举不到设备或开流后没在跑时自动退 DirectSound；有的机器 WASAPI 能开流却没声音，就手动选 DirectSound。**声卡驱动会让整个程序闪退时（RtAudio 原生崩溃），选「系统播放器」**：它完全不加载 audify，把整句写成 WAV 交给系统播放（Windows 用 SoundPlayer、macOS 用 afplay），代价是每句多几十毫秒启动、切句靠终止进程。改完下一句生效。' },
    playbackLead: { title: '播放预缓冲比例', description: '只在本机生成慢于播放时生效：先攒够这一句预计时长的这个比例再开播，减少 CPU / 核显档一顿一顿；0 为关闭（保持原来的「第一块就播」）。留空 / 0 且没手动调过时，CPU / 核显档默认用 0.4；GPU 档保持 0。实测生成快于播放时自动跳过，不会白等；门槛上限 2.4 秒，避免气泡比声音早太多。' },
    playbackMode: { title: '播放策略', auto: '自动（各引擎默认）', continuous: '优先连续（先攒缓冲，少卡顿）', early: '优先开口（首块即播，延迟最低）', description: '统一控制本地流式引擎（PyTorch / gsv.cpp / SoftVoice）的开播缓冲：自动沿用各引擎默认（PyTorch 自适应、gsv.cpp 800ms、SoftVoice 零预缓冲）；优先连续会先攒一段音频再开播以抗欠载（SoftVoice 约 800ms、gsv.cpp 至少 800ms、PyTorch 按历史时长尽力攒一段）；优先开口首块即播。整句返回场景（云端、PyTorch 关闭流式/ROCm、系统播放器）自动等同整句缓冲，此策略不生效。' },
    recommendHints: { title: '显示引擎推荐', description: '在语音页引擎下拉旁显示推荐行，说明为什么推荐本地 / gsv.cpp / 云端。推荐行旁的「不再提醒」会把它关掉（之后不再显示）；想恢复就重新打开本项。默认开启。' },
    gsvLeadMs: { title: 'gsv 播放预缓冲（毫秒）', description: '只对 gsv.cpp 生效：它的流式音频按片段成块到达，先攒够这么多毫秒再开播，减少一段一段的卡顿；0 为第一块就播。默认 800。会和「等气泡」并行执行，桌宠说话不会因此更晚；代价是首声最多晚约这么久。' },
    autoStart: { title: '随 Cortico 启动推理服务', description: '开着时随 Coopanion 预热本机推理服务；关掉后启动时不预热，省显存，但面板试听、桌宠说话和本地语音接口仍会按需拉起。手动点「停止」后不会被自动拉起。' },
    idle: { title: '闲置停服', description: '多久不说话就停掉本机推理服务，把显存和内存让出来；下一句会自动重新加载（显卡档通常十几秒）。0 为不停。只对本机服务生效。手动点「停止」后不会自动重启，也不会被桌宠拉起。' },
    lowMemory: { title: '低内存自动休眠（MiB）', description: '系统可用内存低于这个值（MiB）时，自动停掉本机推理服务（PyTorch / gsv.cpp / SoftVoice）释放资源，下一句再按需拉起；0 为关闭（默认）。只对本机服务生效，正在说话/排队时不会打断。' },
    serverUrl: { title: '已有的 GPT-SoVITS 地址', description: '填写后连接这个 api_v2 服务，不在本机启动，也不下载运行时。' },
    runtimeDir: { title: '自备运行时目录', description: '含 runtime/ 与 api_v2.py 的 GPT-SoVITS 目录（Windows 的 Python 在 runtime\\python.exe，macOS 在 runtime/bin/python3）；建议使用纯英文/ASCII 路径，含中文时面板会给出全局提示。填写后不下载运行时。' },
    promptLanguage: { title: '提示词语言' },
  },
  en: {
    title: 'GPTSovits Voice',
    groupVoice: { title: 'Voice and lines', description: 'Pick the voice, its reference audio and own weights, and how a line is spoken (language, speed, seed).' },
    groupOutput: { title: 'Output and saving', description: 'Where the sound comes out, whether it plays on this computer, and whether lines are written to files.' },
    groupLink: { title: 'Other plugins (QQ voice)', description: 'Hand the voice to QQ: the old plugin (cortico-world-qq-final / NapCat) calls the local voice API, the QQ Bot plugin (cortico-world-qqbot) takes an audio handle, and the oldest one (cortico-world-qq) takes a handle too. Each can be switched on separately.' },
    groupService: { title: 'Inference service', description: 'Tier, start with the app, stop-when-idle, and switching to your own runtime directory or an existing server.' },
    preset: { title: 'Voice', description: 'A preset or a saved voice (a ✓ after the name means fully configured). Add, rename and edit voices on the "Voices" page.' },
    engine: { title: 'Speech engine', description: 'Local = GPT-SoVITS on this machine (base model, weights and voices only apply there); local also offers a gsv.cpp accelerator (experimental, V5 only) or SoftVoice (experimental, Windows + Vulkan / macOS Apple Silicon + Metal); Cloud = an OpenAI-compatible /audio/speech endpoint, no GPU needed; Disabled = turns this plugin\'s voice off (no local runtime is started and no cloud request is sent). Manual switch; cloud mode needs no runtime at all. The main switch is the dropdown at the top of the "Voice" page; when unset, synthesis uses local.' },
    localBackend: {
      title: 'Local inference backend',
      torch: 'PyTorch (full features)',
      gsvcpp: 'gsv.cpp (V5, ~3× faster, experimental)',
      softvoice: 'SoftVoice (fastest start, low VRAM, experimental, Win+Vulkan / Mac Metal)',
      description: 'PyTorch covers v1–v5, training, ASR and denoising; gsv.cpp is a ggml/Vulkan engine for V5 inference only, roughly 3× faster, suited to low-end machines or computers without an NVIDIA GPU; SoftVoice uses Qwen3-TTS Q8 on Vulkan/Metal and supports zero-shot voice packs without training: Windows 10/11 x64 + Vulkan, or macOS Apple Silicon (M1+) with a self-provided Metal runtime. Picking gsv.cpp or SoftVoice shows that backend\'s folder, status and start controls on the Voice page.',
    },
    gsvCppDir: { title: 'gsv.cpp folder', description: 'An extracted gsv.cpp one-click package (with gsv_server, models and the text frontend). Use an ASCII/English path; paths with Chinese characters show a global warning in the panel. The plugin starts it for you; alternatively use the existing-service URL below.' },
    gsvCppUrl: { title: 'Existing gsv.cpp service URL', description: 'If you already run gsv_server yourself, put its URL here (e.g. http://127.0.0.1:9880); the plugin only connects and starts no process.' },
    gsvCppDevice: { title: 'gsv.cpp device', vulkan: 'Vulkan (auto)', cpu: 'CPU (very slow)', description: 'Use Vulkan when a Vulkan 1.2 driver is available (auto lets gsv.cpp choose); on multi-GPU machines a specific GPU index can be selected (vulkan:N, passed as gsv_server --device; the list comes from gsv_server --list-devices); if an old GPU or iGPU cannot run it, CPU is a fallback (about a tenth of real time, not for daily use). Restart gsv.cpp to apply.' },
    torchDevice: { title: 'PyTorch inference GPU', description: 'Only applies to the PyTorch GPU tiers (CUDA / ROCm): Auto uses the default CUDA card and the architecture-matched ROCm card; or pick a GPU index explicitly (CUDA sets CUDA_VISIBLE_DEVICES, ROCm sets HIP_VISIBLE_DEVICES). The CPU tier ignores this setting; restart the inference service to apply.' },
    softvoiceDir: { title: 'SoftVoice full runtime folder', description: 'Root of a complete runtime (with native-runtime.json, the native library (DLL on Windows / libqwen.dylib on macOS), Python and full Q8 models; a fixed-voice speech-only bundle is rejected; on Windows the path must be ASCII/English only). Empty uses the managed runtime downloaded by this plugin; on macOS Apple Silicon a one-click download is available once the archive is published, and a self-provided folder also works; when set, the folder is read-only and never written to.' },
    softvoiceDevice: { title: 'SoftVoice inference device', description: 'Auto prefers an integrated GPU (or the first Vulkan/Metal device when none exists); or pick a device name explicitly (passed to worker --device; missing or duplicate names fail loudly without fallback). The list comes from the devices enumerated by the runtime; changing it reloads the SoftVoice worker.' },
    softvoiceRefPadFrames: { title: 'SoftVoice reference tail pad frames', description: 'Final reference frames repeated at the tail of reference codes (0–16, default 8; builtin 55→63 frames, 0 = baseline). Reloads the worker.' },
    softvoiceFlashAttention: { title: 'SoftVoice Flash Attention', description: 'Use Flash Attention in native inference (default on; false = baseline). If unsupported it fails startup with a clear message instead of silently downgrading.' },
    softvoiceCache: { title: 'SoftVoice utterance cache', description: 'In-memory cache for repeated lines with the same voice (8 MiB cap, default on); cache hits are excluded from RTF and cleared on voice switch/worker stop.' },
    softvoiceGateMode: { title: 'SoftVoice start gate', fast: 'fast (default)', stable: 'stable (steadier, later start)', description: 'Start gate: fast or stable (default fast); stable is steadier under load but starts later. Reloads the worker.' },
    softvoiceHeadTrimMs: { title: 'SoftVoice leading silence kept (ms)', description: 'Pre-roll kept before the first voiced sample (0–40 ms, default 8 ms; 0 keeps none). Reloads the worker.' },
    cloudBase: { title: 'Cloud base URL', description: 'Base URL of the OpenAI-compatible API up to /v1 (for example https://api.openai.com/v1); a full …/audio/speech endpoint also works. Azure builds the host from the region below instead.' },
    cloudProvider: { title: 'Cloud speech provider', description: 'The provider picked at the top of the cloud card switches defaults, visible fields, auth and request shape. "Custom (OpenAI-compatible)" keeps the old behaviour and is also the fallback for unknown providers or old configs.' },
    cloudRegion: { title: 'Azure region', description: 'Azure only, e.g. eastus or eastasia; determines https://{region}.tts.speech.microsoft.com.' },
    cloudGroupId: { title: 'MiniMax Group ID', description: 'MiniMax only; some accounts need it. Leave empty to omit it from the URL.' },
    cloudAppId: { title: 'Volcengine app ID', description: 'Volcengine only; the appid from the console.' },
    cloudCluster: { title: 'Volcengine cluster', description: 'Volcengine only; defaults to volcano_tts. Use the cluster name from the console if different.' },
    cloudModel: { title: 'Cloud model', description: 'The model field of the request, for example tts-1 or FunAudioLLM/CosyVoice2-0.5B; for Breeze Blue use breeze-tts-2, breeze-tts-2.6 (zh/en only) or breeze-tts-2-multilingual, or leave empty to let the provider choose.' },
    cloudVoice: { title: 'Cloud voice', description: 'The selected cloud voice id (the provider voice, e.g. alloy or female-shaonv). Maintain the list in the cloud section of the Voices page; with an official OpenAI endpoint and an empty list, the 6 built-in voices are used automatically.' },
    cloudInstructions: { title: 'Cloud delivery instructions (Breeze Blue)', description: 'Sent as the instructions field to Breeze Blue to direct tone, emotion and delivery; write it in the same language as the line, up to 1000 characters. Leave empty to omit. The bot can override it for one line by passing instruction to sovits_speak; other cloud providers ignore it for now.' },
    cloudTimeout: { title: 'Cloud timeout (ms)', description: 'How long one line may take; a timeout is reported, never retried automatically.' },
    audio: { title: 'Reference audio', description: 'A 3–10 second WAV. The reference audio of the current voice, kept in sync with the "Voices" page.' },
    text: { title: 'Reference transcript', description: 'The exact words spoken in the reference audio.' },
    gptWeights: { title: 'Own GPT weights', description: 'Your own trained s1 weights (.ckpt). Takes effect together with the SoVITS weights below; leave both empty to use the bundled base model. For a custom voice these are the voice’s own weights.' },
    sovitsWeights: { title: 'Own SoVITS weights', description: 'Your own trained s2 weights (.pth). Its version must match the model version (v5turbo LoRA header is 08, v2ProPlus is 06). Editing either field switches the running server in place, no restart.' },
    voiceModel: { title: 'Model version', auto: 'Follow the tier', v5turbo: 'V5 turbo (fast)', v2ProPlus: 'V2 Pro Plus (the other base model, a bit slower)', description: 'Which base model to use. Follow the tier: V5 turbo on the GPU / ROCm tier, V2 Pro Plus on the CPU tier. The GPU tier can also use V2 Pro Plus by hand, for example to load your own trained LoRA; on the local RTX 5070 Ti a 30-character line took about 1.7 s with V5 turbo and 1.9 s with V2 Pro Plus on the GPU tier (roughly 10% apart), and about 7.7 s with V2 Pro Plus on the CPU tier. The first switch to V2 Pro Plus may download about 300 MB more weights, depending on what is already installed. The CPU tier is V2 Pro Plus only: V5 turbo has not been verified on CPU and reports say it is unusably slow, so the code blocks it. The inference server restarts once after a change.' },
    tier: { title: 'Inference tier', auto: 'Auto', cuda: 'GPU (NVIDIA)', rocm: 'GPU (AMD ROCm)', cpu: 'CPU', description: 'Auto uses the GPU tier when an NVIDIA GPU is found; without one, an AMD card from the official list (RX 9070 XT / 9070 GRE / 9070, AI PRO R9700, RX 9060 XT, RX 7900 XTX / 7900 XT / 7900 GRE, PRO W7900 / W7800, RX 7800 XT / 7700 XT / 7700, PRO W7700) uses the ROCm tier; everything else uses the CPU tier. AMD needs Windows 11, Adrenalin 26.2.2 or newer, and long paths enabled in Windows (checked before installing; the plugin never changes system settings itself). Intel GPUs and AMD cards outside the list can only use the CPU tier. GPU tier sits at about 2–3 GB VRAM (1.5–2.5 GB with on-demand loading), but the v5turbo convolution workspace may spike to a dozen GB when plenty of VRAM is free; cap it with the VRAM limit below. ROCm tier: about 2 GB VRAM; CPU tier: about 4–6 GB RAM. macOS can only use the CPU tier and needs an own runtime and weights (see the macOS section in the README). Takes effect when the inference server restarts.' },
    maxVramGb: { title: 'VRAM cap (GB, 0 = unlimited)', description: 'Managed PyTorch runtime only: caps the inference process\'s VRAM. Default 10. With plenty of free memory, v5turbo asks cuDNN for a 12–20 GB convolution workspace; 10 GB and smaller cards are effectively unlimited, while larger cards keep headroom instead of filling up. Measured on a 4090, 10 GB is about as fast as 12 GB but more conservative; raise it if long lines or V2 Pro Plus run out of memory. 0 = unlimited. Restart the inference service to apply.' },
    speed: { title: 'Speech rate', description: '1 is the original rate.' },
    textLang: {
      title: 'Speech language',
      description: 'Independent of the UI language. Chinese / Cantonese: reads the chat line as-is (the model must write colloquial Cantonese for the Cantonese option); English / Japanese / Korean / German / French / Spanish / Italian / Russian / Portuguese: translates the chat line into that language first (the bubble text stays unchanged); Follow the text: no translation, the language is picked from each line (Cantonese markers → Cantonese, Han-only → Chinese, kana-only → Japanese, Hangul → Korean, Latin-only → English); lines mixing kana with Han, or Hangul with Han/kana, are passed to the runtime as-is for per-segment detection and synthesized in one go. SoftVoice supports 10 speech languages (zh/en/ja/ko/de/fr/es/it/ru/pt); German/French/Spanish/Italian/Russian/Portuguese work only as explicit choices and are not guessed by Follow the text; when selected the plugin translates for them (Latin-script source text is treated as already in a Latin target language and not translated twice), and falls back to the source language when no translation model is configured or translation fails. Cantonese (yue) is still unsupported. PyTorch / gsv.cpp / cloud still support auto/zh/yue/en/ja (plus per-line ko); de/fr/es/it/ru/pt are SoftVoice-only.',
      auto: 'Follow the text (no translation)', zh: 'Chinese (read as-is)', yue: 'Cantonese (read as-is)', en: 'English (translate first)', ja: '日本語 (translate first)',
      ko: '한국어 (translate first)', de: 'Deutsch (translate first)', fr: 'Français (translate first)', es: 'Español (translate first)', it: 'Italiano (translate first)', ru: 'Русский (translate first)', pt: 'Português (translate first)',
    },
    translateEndpoint: { title: 'Translation API URL', description: 'Base URL of an OpenAI-compatible API (e.g. https://api.deepseek.com/v1). Used to translate the chat line before speaking when the speech language asks for translation; empty reads the text as-is.' },
    translateApiKeySecret: { title: 'Translation key variable', description: 'Name of the variable in the deployment .env (e.g. DEEPSEEK_API_KEY), not the key itself; empty sends no auth header.' },
    translateModel: { title: 'Translation model', description: 'e.g. deepseek-chat. Translation turns on when the URL, variable and model are all set.' },
    saveAudio: { title: 'Save the speech to files', description: 'Also writes every synthesized line to a WAV file, so other programs (a QQ bot, for example) can send it.' },
    saveDir: { title: 'Speech folder', description: 'Empty uses gpt-sovits\\out under the plugin data folder.' },
    saveKeepHours: { title: 'Keep speech files (hours)', description: 'Only removes line-*.wav files written by this plugin, nothing else; expired ones are swept whenever a new line is saved. 0 keeps everything.' },
    shareAudio: { title: 'Hand each line to other plugins', description: 'Returns the finished line as a result attachment, so plugins like QQ can send the same audio with the [blob …] handle instead of reading a file (the QQ Bot plugin\'s qqbot_send_message takes it as voice). The line must finish synthesizing first, so the bubble appears a little later than before.' },
    playLocally: { title: 'Play on this computer', description: 'When off, lines are synthesized but not played here — handy when the voice only goes to QQ. Bubbles are unaffected; for a single line, have the bot pass silent to sovits_speak.' },
    httpApi: { title: 'Serve a local voice API', description: 'For any plugin that synthesizes voice itself: point its voice model URL at this computer (default http://127.0.0.1:9880) and it can synthesize with this voice. Loopback only, optional token; toggling it or changing the port takes effect immediately, and if the port is taken the panel explains why and waits for a new one. QQ is only one consumer: the QQ Bot plugin (cortico-world-qqbot) does not use this address — enable "QQ Bot voice bars" below for it.' },
    httpPort: { title: 'Voice API port', description: 'Defaults to 9880. If it clashes with something else, including this plugin\'s own inference service (api_v2 also defaults to 9880), use a free port such as 9883; it retries immediately.' },
    httpToken: { title: 'Voice API token', description: 'Empty means no check (the server listens on loopback only). When set, callers must send Authorization: Bearer or ?token=. Changes apply immediately (the API rebinds once).' },
    channelVoice: { title: 'Channel voice comes from the other plugin', description: 'For the old QQ plugin (cortico-world-qq-final / NapCat), which synthesizes voice itself: when on, the prompt tells the bot not to call sovits_speak when replying through qq_send, and to pass voice=true so that plugin fetches the voice from the local voice API. Needs "Serve a local voice API". The QQ Bot plugin (cortico-world-qqbot) does not use this rule; use "QQ Bot voice bars" below instead.' },
    qqbotVoice: { title: 'QQ Bot voice bars', description: 'For the QQ Bot plugin (cortico-world-qqbot): when on, the prompt tells the bot to call sovits_speak with silent: true first, then pass the [blob …] handle from the result as voice to qqbot_send_message, so text and the voice bar arrive in one message and nothing is played here. Needs FFmpeg (the QQ Bot plugin converts the WAV to SILK); voice bars work in direct chats and groups only, channels accept images only. It can be on together with "Channel voice comes from the other plugin" — each rule names its own reply tool.' },
    singUrl: { title: 'Singing plugin endpoint', description: 'Address of the DiffSinger singing plugin (cortico-world-singer-for-coopanion), http://127.0.0.1:9882 by default. On the QQ voice channel, a line starting with 【唱】 is handed to it and sung; empty disables the hand-off and the line is read as normal speech. If singing fails (plugin missing, engine not ready) the line falls back to normal speech.' },
    // The generic output endpoint was removed in 0.8.8; old pushEnabled / pushUrl / pushToken keys are ignored.

    rvcEnabled: { title: 'Voice conversion (RVC) at the exit', description: 'Hands every finished line to the local RVC plugin once before it goes out. Only affects audio for other plugins; when RVC is off, slow or failing, the original audio is returned and the chain never breaks.' },
    rvcEndpoint: { title: 'RVC endpoint', description: 'Defaults to http://127.0.0.1:9881, the loopback API of cortico-world-rvc-for-coopanion.' },
    rvcToken: { title: 'RVC API token', description: 'Fill in the same value when the RVC plugin has a token; empty means it checks nothing.' },
    rvcTimeoutMs: { title: 'RVC timeout (ms)', description: 'Upper bound for one conversion, 8000 by default. On timeout the conversion is skipped and the original audio goes out.' },
    rvcPitch: { title: 'RVC pitch (semitones)', description: '0 keeps the original key; a male voice to female is usually around +12.' },
    rvcIndexRate: { title: 'RVC index rate', description: '0..1; higher sticks closer to the voice but may leak the source accent.' },
    rvcProtect: { title: 'RVC protect voiceless consonants', description: '0..0.5; keeps sibilants and breaths from being smeared by the conversion.' },
    seed: { title: 'Sampling seed', description: '-1 resamples every time (the same line sounds different each run); 0 or a positive integer fixes it, making the same line byte-identical.' },
    volume: { title: 'Volume' },
    outputDevice: { title: 'Output device', description: 'Empty follows the current Windows default output and reopens after headset / Bluetooth changes; a device name pins it.', system: 'System default' },
    audioBackend: { title: 'Audio backend', auto: 'Auto (WASAPI first)', wasapi: 'WASAPI', directsound: 'DirectSound', system: 'System player (safe mode)', description: 'Which audio interface plays the voice here. Auto tries WASAPI first and falls back to DirectSound when it finds no device, cannot open one, or the stream stops right after opening; on some machines WASAPI opens a stream but stays silent, so pick DirectSound by hand. **When the sound driver crashes the whole app (a native fault inside RtAudio), pick "System player"**: it never loads audify and writes each line to a WAV for the system to play (SoundPlayer on Windows, afplay on macOS). The cost is a few dozen milliseconds per line and cutting by terminating the player process. Takes effect on the next line.' },
    playbackLead: { title: 'Playback pre-buffer ratio', description: 'Only applies when local synthesis is slower than playback: wait until this fraction of the estimated line duration is buffered before starting, smoothing the stutter on CPU / iGPU tiers. 0 keeps the old "play the first chunk immediately" behaviour. When left at 0 and never adjusted manually, CPU / iGPU PyTorch defaults to 0.4; the GPU tier stays at 0. Skipped automatically when synthesis is faster than playback, and capped at 2.4 s so the bubble never runs ahead of the voice.' },
    playbackMode: { title: 'Playback strategy', auto: 'Auto (per-engine defaults)', continuous: 'Prefer continuous (buffer first)', early: 'Prefer low latency (first chunk plays)', description: 'Unified start-buffer policy for local streaming engines (PyTorch / gsv.cpp / SoftVoice): Auto keeps each engine default (PyTorch adaptive, gsv.cpp 800 ms, SoftVoice no pre-buffer); Prefer continuous buffers some audio before starting to avoid underruns (SoftVoice ~800 ms, gsv.cpp at least 800 ms, PyTorch based on measured duration); Prefer low latency plays the first chunk immediately. Whole-line engines (cloud, PyTorch with streaming off / ROCm, system player) are always whole-line buffered and ignore this policy.' },
    recommendHints: { title: 'Show engine recommendation', description: 'Shows a recommendation line next to the engine dropdown on the Voice page, explaining why local / gsv.cpp / cloud is suggested. "Don\'t remind me again" next to it hides the line permanently; reopen this option to restore it. On by default.' },
    gsvLeadMs: { title: 'gsv playback pre-buffer (ms)', description: 'gsv.cpp only: its stream arrives in bursts, so buffer this many milliseconds before playback starts to smooth the gaps; 0 plays the first chunk immediately. Default 800. Runs in parallel with the bubble wait, so pet speech is not delayed further; the first sound may start up to this much later.' },
    autoStart: { title: 'Start the inference server with Cortico', description: 'On warms up the local inference server with Coopanion. Off skips the warm-up to save VRAM, but panel previews, pet speech and the local voice API still start it on demand. A manual Stop is never overridden.' },
    idle: { title: 'Stop when idle', description: 'Stops the local inference server after this many minutes without speech, freeing VRAM and RAM; the next line reloads it (usually ten-odd seconds on GPU). 0 keeps it running. Local server only. A manual Stop is never restarted, including by the pet.' },
    lowMemory: { title: 'Sleep when memory is low (MiB)', description: 'When available system memory drops below this value (MiB), stops the local inference server (PyTorch / gsv.cpp / SoftVoice) to free resources; the next line restarts it on demand. 0 disables it (default). Local server only; never interrupts a line that is playing or queued.' },
    serverUrl: { title: 'Existing GPT-SoVITS address', description: 'Connects to this api_v2 server instead of starting one here; nothing is downloaded.' },
    runtimeDir: { title: 'Own runtime directory', description: 'A GPT-SoVITS directory with runtime/ and api_v2.py (Python at runtime\\python.exe on Windows, runtime/bin/python3 on macOS); use an ASCII/English path — paths with Chinese characters show a global warning in the panel; the runtime is not downloaded.' },
    promptLanguage: { title: 'Prompt language' },
  },
};

/** 推理档的可选值。显卡档的运行时包只有 win-x64：别的平台只给「自动 / CPU」，选了也没包可下。 */
export function tierOptions(language: Language, platform: Platform = process.platform): Array<{ value: string; label: string }> {
  const t = pick(language, TEXT).tier;
  const cpu = { value: 'cpu', label: t.cpu };
  if (platform !== 'win32') return [{ value: 'auto', label: t.auto }, cpu];
  return [{ value: 'auto', label: t.auto }, { value: 'cuda', label: t.cuda }, { value: 'rocm', label: t.rocm }, cpu];
}

export function modelVersionOptions(language: Language): Array<{ value: string; label: string }> {
  const t = pick(language, TEXT).voiceModel;
  return [{ value: 'auto', label: t.auto }, { value: 'v5turbo', label: t.v5turbo }, { value: 'v2ProPlus', label: t.v2ProPlus }];
}

export function localBackendOptions(
  language: Language,
  platform: Platform = process.platform,
  arch: string = process.arch,
): Array<{ value: string; label: string }> {
  const t = pick(language, TEXT).localBackend;
  const options = [{ value: 'torch', label: t.torch }, { value: 'gsv-cpp', label: t.gsvcpp }];
  // SoftVoice 支持 Windows x64 + Vulkan 与 macOS Apple Silicon + Metal；其他平台隐藏选项，但不改写已有配置值。
  if (platform === 'win32' || (platform === 'darwin' && arch === 'arm64')) options.push({ value: 'softvoice', label: t.softvoice });
  return options;
}

/** WASAPI / DirectSound 是 Windows 的音频接口；macOS 用系统的 afplay，只留「自动」。 */
export function audioBackendOptions(language: Language, platform: Platform = process.platform): Array<{ value: string; label: string }> {
  const t = pick(language, TEXT).audioBackend;
  const auto = { value: 'auto', label: t.auto };
  if (platform !== 'win32') return [auto];
  // 「系统播放器」在 Windows 上也有意义：声卡驱动让 audify 原生崩溃时用它绕开（issue #13）。
  return [auto, { value: 'wasapi', label: t.wasapi }, { value: 'directsound', label: t.directsound }, { value: 'system', label: t.system }];
}

export const promptLanguageOptions = (): Array<{ value: string; label: string }> =>
  [{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }];

export type TextLanguageScope = 'base' | 'softvoice' | 'all';

/**
 * 语音语言下拉选项，按当前引擎能力过滤：
 * - base：PyTorch / gsv.cpp（auto/zh/yue/en/ja）；
 * - softvoice：SoftVoice 10 种（不含 yue）；
 * - all：并集（定义层默认；云端或通用配置页用）。
 */
export function textLanguageOptions(language: Language, scope: TextLanguageScope = 'base'): Array<{ value: string; label: string }> {
  const t = pick(language, TEXT).textLang;
  const auto = { value: 'auto', label: t.auto };
  const base = [
    { value: 'zh', label: t.zh },
    { value: 'yue', label: t.yue },
    { value: 'en', label: t.en },
    { value: 'ja', label: t.ja },
  ];
  if (scope === 'base') return [auto, ...base];
  const softvoice = [
    { value: 'zh', label: t.zh },
    { value: 'en', label: t.en },
    { value: 'ja', label: t.ja },
    { value: 'ko', label: t.ko },
    { value: 'de', label: t.de },
    { value: 'fr', label: t.fr },
    { value: 'es', label: t.es },
    { value: 'it', label: t.it },
    { value: 'ru', label: t.ru },
    { value: 'pt', label: t.pt },
  ];
  if (scope === 'softvoice') return [auto, ...softvoice];
  return [auto, ...base, ...softvoice.filter((o) => !base.some((b) => b.value === o.value))];
}

export const systemDeviceLabel = (language: Language): string => pick(language, TEXT).outputDevice.system;

/**
 * 配置按用途拆成多组：设置页会把每组渲染成一张可折叠卡片，避免一长条。
 * 组 id 唯一即可，值仍写在 `worlds.gpt-sovits.*` 下。
 */
export function configGroups(language: Language): ConfigGroup[] {
  const t = pick(language, TEXT);
  const owner = `world:${GPT_SOVITS_ID}`;
  return [
    {
      id: owner,
      owner,
      schema: {
        type: 'object',
        title: t.groupVoice.title,
        description: t.groupVoice.description,
        properties: {
          [`${K}.ttsEngine`]: { type: 'string', title: t.engine.title, description: t.engine.description, enum: ['', 'none', 'local', 'cloud'], 'x-hot': true },
          [`${K}.cloudBaseUrl`]: { type: 'string', title: t.cloudBase.title, description: t.cloudBase.description, 'x-hot': true },
          [`${K}.cloudProvider`]: { type: 'string', title: t.cloudProvider.title, description: t.cloudProvider.description, enum: ['', ...listedCloudProviders().map((p) => p.id)], 'x-hot': true },
          [`${K}.cloudRegion`]: { type: 'string', title: t.cloudRegion.title, description: t.cloudRegion.description, 'x-hot': true },
          [`${K}.cloudGroupId`]: { type: 'string', title: t.cloudGroupId.title, description: t.cloudGroupId.description, 'x-hot': true },
          [`${K}.cloudAppId`]: { type: 'string', title: t.cloudAppId.title, description: t.cloudAppId.description, 'x-hot': true },
          [`${K}.cloudCluster`]: { type: 'string', title: t.cloudCluster.title, description: t.cloudCluster.description, 'x-hot': true },
          [`${K}.cloudModel`]: { type: 'string', title: t.cloudModel.title, description: t.cloudModel.description, 'x-hot': true },
          [`${K}.cloudVoiceId`]: { type: 'string', title: t.cloudVoice.title, description: t.cloudVoice.description, 'x-hot': true },
          [`${K}.cloudInstructions`]: { type: 'string', title: t.cloudInstructions.title, description: t.cloudInstructions.description, 'x-hot': true },
          [`${K}.cloudTimeoutMs`]: { type: 'number', title: t.cloudTimeout.title, description: t.cloudTimeout.description, minimum: 5000, maximum: 300000, multipleOf: 1000, 'x-hot': true },
          [`${K}.voice.preset`]: { type: 'string', title: t.preset.title, description: t.preset.description, 'x-options': VOICE_OPTIONS, 'x-hot': true },
          [`${K}.voice.audio`]: { type: 'string', title: t.audio.title, description: t.audio.description, 'x-path': { kind: 'file', extensions: ['.wav'] }, 'x-hot': true },
          [`${K}.voice.text`]: { type: 'string', title: t.text.title, description: t.text.description, 'x-hot': true },
          [`${K}.weights.gpt`]: { type: 'string', title: t.gptWeights.title, description: t.gptWeights.description, 'x-path': { kind: 'file', extensions: ['.ckpt'] }, 'x-hot': true },
          [`${K}.weights.sovits`]: { type: 'string', title: t.sovitsWeights.title, description: t.sovitsWeights.description, 'x-path': { kind: 'file', extensions: ['.pth'] }, 'x-hot': true },
          [`${K}.textLang`]: { type: 'string', title: t.textLang.title, description: t.textLang.description, 'x-options': TEXT_LANGUAGE_OPTIONS, 'x-hot': true },
          [`${K}.translateEndpoint`]: { type: 'string', title: t.translateEndpoint.title, description: t.translateEndpoint.description, 'x-hot': true },
          [`${K}.translateApiKeySecret`]: { type: 'string', title: t.translateApiKeySecret.title, description: t.translateApiKeySecret.description, 'x-hot': true },
          [`${K}.translateModel`]: { type: 'string', title: t.translateModel.title, description: t.translateModel.description, 'x-hot': true },
          [`${K}.speed`]: { type: 'number', title: t.speed.title, description: t.speed.description, minimum: SPEED_MIN, maximum: SPEED_MAX, multipleOf: .05, 'x-hot': true },
          [`${K}.seed`]: { type: 'number', title: t.seed.title, description: t.seed.description, minimum: SEED_RANDOM, multipleOf: 1, 'x-hot': true },
          [`${K}.promptLanguage`]: { type: 'string', title: t.promptLanguage.title, 'x-options': PROMPT_LANGUAGE_OPTIONS, 'x-hot': true },
        },
      },
    },
    {
      id: `${owner}:output`,
      owner,
      schema: {
        type: 'object',
        title: t.groupOutput.title,
        description: t.groupOutput.description,
        properties: {
          [`${K}.playLocally`]: { type: 'boolean', title: t.playLocally.title, description: t.playLocally.description, 'x-hot': true },
          [`${K}.volume`]: { type: 'number', title: t.volume.title, minimum: 0, maximum: 1, multipleOf: .05, 'x-hot': true },
          [`${K}.outputDevice`]: { type: 'string', title: t.outputDevice.title, description: t.outputDevice.description, 'x-options': DEVICE_OPTIONS, 'x-hot': true },
          [`${K}.audioBackend`]: { type: 'string', title: t.audioBackend.title, description: t.audioBackend.description, enum: [...AUDIO_BACKEND_VALUES], 'x-options': AUDIO_BACKEND_OPTIONS, 'x-hot': true },
          [`${K}.playbackLead`]: { type: 'number', title: t.playbackLead.title, description: t.playbackLead.description, minimum: 0, maximum: PLAYBACK_LEAD_MAX, multipleOf: .01, 'x-hot': true },
          [`${K}.playbackMode`]: { type: 'string', title: t.playbackMode.title, description: t.playbackMode.description, 'x-options': PLAYBACK_MODE_OPTIONS, 'x-hot': true },
          [`${K}.recommendHints`]: { type: 'boolean', title: t.recommendHints.title, description: t.recommendHints.description, 'x-hot': true },
          [`${K}.gsvLeadMs`]: { type: 'number', title: t.gsvLeadMs.title, description: t.gsvLeadMs.description, minimum: 0, maximum: GSV_LEAD_MAX_MS, multipleOf: 100, 'x-hot': true },
          [`${K}.saveAudio`]: { type: 'boolean', title: t.saveAudio.title, description: t.saveAudio.description, 'x-hot': true },
          [`${K}.saveDir`]: { type: 'string', title: t.saveDir.title, description: t.saveDir.description, 'x-path': { kind: 'directory' }, 'x-hot': true },
          [`${K}.saveKeepHours`]: { type: 'number', title: t.saveKeepHours.title, description: t.saveKeepHours.description, minimum: 0, multipleOf: 1, 'x-hot': true },
        },
      },
    },
    {
      id: `${owner}:link`,
      owner,
      schema: {
        type: 'object',
        title: t.groupLink.title,
        description: t.groupLink.description,
        properties: {
          [`${K}.httpApi`]: { type: 'boolean', title: t.httpApi.title, description: t.httpApi.description, 'x-hot': true },
          [`${K}.httpPort`]: { type: 'number', title: t.httpPort.title, description: t.httpPort.description, minimum: 1, maximum: 65535, multipleOf: 1, 'x-hot': true },
          [`${K}.httpToken`]: { type: 'string', title: t.httpToken.title, description: t.httpToken.description, 'x-hot': true },
          [`${K}.channelVoice`]: { type: 'boolean', title: t.channelVoice.title, description: t.channelVoice.description, 'x-hot': true },
          [`${K}.qqbotVoice`]: { type: 'boolean', title: t.qqbotVoice.title, description: t.qqbotVoice.description, 'x-hot': true },
          [`${K}.singUrl`]: { type: 'string', title: t.singUrl.title, description: t.singUrl.description, 'x-hot': true },
          [`${K}.shareAudio`]: { type: 'boolean', title: t.shareAudio.title, description: t.shareAudio.description, 'x-hot': true },
          [`${K}.rvc.enabled`]: { type: 'boolean', title: t.rvcEnabled.title, description: t.rvcEnabled.description, 'x-hot': true },
          [`${K}.rvc.endpoint`]: { type: 'string', title: t.rvcEndpoint.title, description: t.rvcEndpoint.description, 'x-hot': true },
          [`${K}.rvc.token`]: { type: 'string', title: t.rvcToken.title, description: t.rvcToken.description, 'x-hot': true },
          [`${K}.rvc.timeoutMs`]: { type: 'number', title: t.rvcTimeoutMs.title, description: t.rvcTimeoutMs.description, minimum: RVC_TIMEOUT_MIN, maximum: RVC_TIMEOUT_MAX, multipleOf: 100, 'x-hot': true },
          [`${K}.rvc.pitch`]: { type: 'number', title: t.rvcPitch.title, description: t.rvcPitch.description, minimum: -24, maximum: 24, multipleOf: 1, 'x-hot': true },
          [`${K}.rvc.indexRate`]: { type: 'number', title: t.rvcIndexRate.title, description: t.rvcIndexRate.description, minimum: RVC_INDEX_MIN, maximum: RVC_INDEX_MAX, multipleOf: 0.05, 'x-hot': true },
          [`${K}.rvc.protect`]: { type: 'number', title: t.rvcProtect.title, description: t.rvcProtect.description, minimum: RVC_PROTECT_MIN, maximum: RVC_PROTECT_MAX, multipleOf: 0.01, 'x-hot': true },
        },
      },
    },
    {
      id: `${owner}:service`,
      owner,
      schema: {
        type: 'object',
        title: t.groupService.title,
        description: t.groupService.description,
        properties: {
          [`${K}.localBackend`]: {
            type: 'string',
            title: t.localBackend.title,
            description: t.localBackend.description,
            enum: [...LOCAL_BACKEND_VALUES],
            'x-options': LOCAL_BACKEND_OPTIONS,
            'x-hot': true,
          },
          [`${K}.gsvCppDir`]: { type: 'string', title: t.gsvCppDir.title, description: t.gsvCppDir.description, 'x-path': { kind: 'directory' }, 'x-hot': true },
          [`${K}.gsvCppUrl`]: { type: 'string', title: t.gsvCppUrl.title, description: t.gsvCppUrl.description, 'x-hot': true },
          [`${K}.gsvCppDevice`]: { type: 'string', title: t.gsvCppDevice.title, description: t.gsvCppDevice.description, 'x-options': GSV_DEVICE_OPTIONS, 'x-hot': true },
          [`${K}.softvoiceDir`]: { type: 'string', title: t.softvoiceDir.title, description: t.softvoiceDir.description, 'x-path': { kind: 'directory' }, 'x-hot': true },
          [`${K}.softvoiceDevice`]: { type: 'string', title: t.softvoiceDevice.title, description: t.softvoiceDevice.description, 'x-options': SOFTVOICE_DEVICE_OPTIONS, 'x-hot': true },
          [`${K}.softvoiceRefPadFrames`]: { type: 'number', title: t.softvoiceRefPadFrames.title, description: t.softvoiceRefPadFrames.description, minimum: SOFTVOICE_PAD_MIN, maximum: SOFTVOICE_PAD_MAX, multipleOf: 1, 'x-hot': true },
          [`${K}.softvoiceFlashAttention`]: { type: 'boolean', title: t.softvoiceFlashAttention.title, description: t.softvoiceFlashAttention.description, 'x-hot': true },
          [`${K}.softvoiceCache`]: { type: 'boolean', title: t.softvoiceCache.title, description: t.softvoiceCache.description, 'x-hot': true },
          [`${K}.softvoiceGateMode`]: { type: 'string', title: t.softvoiceGateMode.title, description: t.softvoiceGateMode.description, enum: [...SOFTVOICE_GATE_VALUES], 'x-hot': true },
          [`${K}.softvoiceHeadTrimMs`]: { type: 'number', title: t.softvoiceHeadTrimMs.title, description: t.softvoiceHeadTrimMs.description, minimum: SOFTVOICE_HEAD_TRIM_MIN, maximum: SOFTVOICE_HEAD_TRIM_MAX, multipleOf: 1, 'x-hot': true },
          [`${K}.tier`]: { type: 'string', title: t.tier.title, description: t.tier.description, 'x-options': TIER_OPTIONS, 'x-hot': true },
          [`${K}.torchDevice`]: { type: 'string', title: t.torchDevice.title, description: t.torchDevice.description, 'x-options': TORCH_DEVICE_OPTIONS, 'x-hot': true },
          [`${K}.maxVramGb`]: { type: 'number', title: t.maxVramGb.title, description: t.maxVramGb.description, minimum: 0, maximum: VRAM_CAP_MAX_GB, multipleOf: 1, 'x-hot': true },
          // 也写一份 enum：有的渲染器只认 enum 才画下拉，光有 x-options 会退化成一个手填的输入框。
          [`${K}.voiceModel`]: {
            type: 'string',
            title: t.voiceModel.title,
            description: t.voiceModel.description,
            enum: [...MODEL_VERSION_VALUES],
            'x-options': MODEL_VERSION_OPTIONS,
            'x-hot': true,
          },
          [`${K}.autoStart`]: { type: 'boolean', title: t.autoStart.title, 'x-hot': true },
          [`${K}.idleMinutes`]: { type: 'number', title: t.idle.title, description: t.idle.description, minimum: 0, multipleOf: 1, 'x-hot': true },
          [`${K}.lowMemorySleepMiB`]: { type: 'number', title: t.lowMemory.title, description: t.lowMemory.description, minimum: 0, maximum: 65536, multipleOf: 1, 'x-hot': true },
          [`${K}.serverUrl`]: { type: 'string', title: t.serverUrl.title, description: t.serverUrl.description, 'x-hot': true },
          [`${K}.runtimeDir`]: { type: 'string', title: t.runtimeDir.title, description: t.runtimeDir.description, 'x-hot': true },
        },
      },
    },
  ];
}
