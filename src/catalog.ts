/**
 * 钉住的运行时包与权重：每个文件写明字节数、SHA-256 与按顺序尝试的来源。
 *
 * 运行时包是本仓 `scripts/build-runtime.sh` 打出来的 zip:上游 GPT-SoVITS 在 UPSTREAM_COMMIT 的推理代码、
 * `runtime/` 里的独立 CPython 3.12 与依赖(显卡档带 CUDA 版 torch 与 FlashAttention)、G2PW 与 NLTK、
 * Open JTalk 词典;不含 `GPT_SoVITS/pretrained_models/`,那里在启动前接到权重目录。
 */
import type { Tier } from './config.ts';

export const UPSTREAM_REPO = 'RVC-Boss/GPT-SoVITS';
export const UPSTREAM_COMMIT = 'e91506f1fba265e1841617c3042a1573206a7351';

/** 运行时版本：上游 commit 短号加本仓的打包序号。 */
export const RUNTIME_VERSION = 'e91506f-1';

export interface PinnedFile {
  /** 落盘的相对路径。 */
  path: string;
  bytes: number;
  sha256: string;
  /** 下载地址，按顺序尝试。 */
  sources: readonly string[];
}

/** 一档运行时：一个 zip,可分片(GitHub Release 单个附件不能超过 2 GiB),按顺序拼回后校验整体。 */
export interface RuntimeAsset {
  file: string;
  bytes: number;
  sha256: string;
  /** 整包的下载地址，按顺序尝试。 */
  sources: readonly string[];
  /** 分片的下载地址;整包地址都失败后才用。 */
  parts?: ReadonlyArray<{ bytes: number; sources: readonly string[] }>;
}

const MS_OWN = 'https://www.modelscope.cn/models/Phantivia/gpt-sovits-for-coopanion/resolve/master';
const GH_OWN = `https://github.com/Phantivia/cortico-world-gpt-sovits-for-coopanion/releases/download/runtime-${RUNTIME_VERSION}`;
/** ROCm 档由本仓自己托管：整包放魔搭，分片放本仓的 GitHub Release。 */
const MS_SELF = 'https://www.modelscope.cn/models/wocwang/gpt-sovits-for-coopanion/resolve/master';
const GH_SELF = `https://github.com/wocwang/cortico-world-gpt-sovits-for-coopanion/releases/download/runtime-${RUNTIME_VERSION}`;

/**
 * GitHub Release 附件的来源顺序：官方排第一，两个公共加速前缀作回落。
 * 官方在国内经常直接连不上（实测 0 字节即断），加速前缀只在官方失败后才试，SHA-256 仍按整包校验。
 */
const ghParts = (url: string): readonly string[] => [url, `https://ghfast.top/${url}`, `https://gh-proxy.com/${url}`];

const CUDA_FILE = `gpt-sovits-${RUNTIME_VERSION}-win-x64-cu128.zip`;
const CPU_FILE = `gpt-sovits-${RUNTIME_VERSION}-win-x64-cpu.zip`;
const ROCM_FILE = `gpt-sovits-${RUNTIME_VERSION}-win-x64-rocm.zip`;

/**
 * 魔搭放整包;GitHub Release 放不下 2 GiB 以上的整包，显卡档在那里只有分片。
 *
 * `rocm` 是独立的一档，绝不覆盖共享的 `cuda` 目录（本插件、RVC、DiffSinger 共用
 * `runtimes/gpt-sovits/<版本>/<档>`）。`bytes` 为 0 表示这一档还没发布，`RuntimeJob.published()`
 * 据此在面板上说清楚，`auto` 也会退回 CPU；发布时把整包实测字节、SHA-256 与分片字节填进来。
 * 2026-11-01 的包：3,140,067,689 B，两片（1,992,294,400 + 1,147,773,289），解压后 7,077 MiB。
 */
export const RUNTIME_ASSETS: Readonly<Record<Tier, RuntimeAsset>> = {
  cuda: {
    file: CUDA_FILE,
    bytes: 4140732064,
    sha256: '87c775a93f9b13195b83bc2901a6176f771e31076bc051acf07a5ccca1db7a78',
    sources: [`${MS_OWN}/runtime/${CUDA_FILE}`],
    parts: [
      { bytes: 1992294400, sources: ghParts(`${GH_OWN}/${CUDA_FILE}.part0`) },
      { bytes: 1992294400, sources: ghParts(`${GH_OWN}/${CUDA_FILE}.part1`) },
      { bytes: 156143264, sources: ghParts(`${GH_OWN}/${CUDA_FILE}.part2`) },
    ],
  },
  cpu: {
    file: CPU_FILE,
    bytes: 1036310624,
    sha256: '9ce348074e941388544b4db072ee0b9cfc50c9bd420e61f13ee9364fe90152e1',
    // GitHub 整包同样排在官方之后挂两个加速前缀：魔搭不通时不必啃几十 KB/s 的直连。
    sources: [`${MS_OWN}/runtime/${CPU_FILE}`, ...ghParts(`${GH_OWN}/${CPU_FILE}`)],
  },
  rocm: {
    file: ROCM_FILE,
    bytes: 3140067689,
    sha256: '0b3f7f709f7f5f7f0dde62488a7bcab0a4d31dce46d1cf53ecc0e6bbbdccc945',
    sources: [`${MS_SELF}/runtime/${ROCM_FILE}`],
    parts: [
      { bytes: 1992294400, sources: ghParts(`${GH_SELF}/${ROCM_FILE}.part0`) },
      { bytes: 1147773289, sources: ghParts(`${GH_SELF}/${ROCM_FILE}.part1`) },
    ],
  },
};

/**
 * gsv.cpp 一键包（实验后端，仅 V5）：Windows x64，内含引擎、V5 GGUF 模型、文本前端与独立 Python。
 * 国内优先 hf-mirror，官方 Hugging Face 兜底；SHA-256 与字节数按 v0.1.0 实测钉死。
 */
export const GSV_VERSION = '0.1.0';
export const GSV_ASSET: PinnedFile = {
  path: `GSV.CPP-win64-${GSV_VERSION}.zip`,
  bytes: 3_391_530_739,
  sha256: '852eaceb994d7e7422c62cb8153e80f19b2d759382e744d98ba186b3f16fccab',
  sources: [
    `https://hf-mirror.com/KakaruHayate/GSV.CPP/resolve/main/windows/GSV.CPP-win64-${GSV_VERSION}.zip`,
    `https://huggingface.co/KakaruHayate/GSV.CPP/resolve/main/windows/GSV.CPP-win64-${GSV_VERSION}.zip`,
  ],
};

/** 解压后实测约 3.89 GB；下载 + 解压至少留 8 GB。 */
export const GSV_EXTRACT_BYTES = 4_180_000_000;

/**
 * SoftVoice（轻核语音）第四种本机引擎（上游 v0.5.8）：
 * - 首选下载：本仓整理好的「完整运行时整包」（ModelScope，含完整 Q8 模型与
 *   可提取音色特征的编码器，安装即完整版，约 1.27 GB）；
 * - 可选：上游便携包（固定音色 speechOnly，约 1.17 GB），装到独立目录，仅内置音色；
 * - 兜底：若完整整包下载失败，仍可按旧流程下载上游便携包 + hf-mirror 完整 Q8 模型替换。
 */
export const SOFTVOICE_VERSION = '0.5.8';
const SOFTVOICE_MS = 'https://www.modelscope.cn/models/wocwang/softvoice-for-coopanion/resolve/master';
const SOFTVOICE_GH = `https://github.com/scarlet20252025-cloud/coopanion-soft-voice/releases/download/v${SOFTVOICE_VERSION}`;
export const SOFTVOICE_COMPLETE_RUNTIME: PinnedFile = {
  path: `softvoice-${SOFTVOICE_VERSION}-full-win-x64.zip`,
  bytes: 1_271_768_107,
  sha256: 'eec3024da3d4dca833302e3821325dbcf601bbffb02ed3c38afae985aebbe9cc',
  sources: [`${SOFTVOICE_MS}/${`softvoice-${SOFTVOICE_VERSION}-full-win-x64.zip`}`],
};
export const SOFTVOICE_PORTABLE: PinnedFile = {
  path: `coopanion-local-voice-${SOFTVOICE_VERSION}-windows-x64.zip`,
  bytes: 1_169_757_822,
  sha256: '1fdc5b3d57c4ddf0cfffcd57b02baf4b54cbd9a02f525bf971758f23f40ce4d8',
  sources: [
    `${SOFTVOICE_MS}/${`coopanion-local-voice-${SOFTVOICE_VERSION}-windows-x64.zip`}`,
    ...ghParts(`${SOFTVOICE_GH}/${`coopanion-local-voice-${SOFTVOICE_VERSION}-windows-x64.zip`}`),
  ],
};

const SOFTVOICE_MODEL_REV = 'b7ee2e8c7459c3bea99da23e3d178125a7d1713c';
const softvoiceModel = (name: string, bytes: number, sha256: string): PinnedFile => ({
  path: name,
  bytes,
  sha256,
  sources: [
    `https://hf-mirror.com/Serveurperso/Qwen3-TTS-GGUF/resolve/${SOFTVOICE_MODEL_REV}/${name}`,
    `https://huggingface.co/Serveurperso/Qwen3-TTS-GGUF/resolve/${SOFTVOICE_MODEL_REV}/${name}`,
  ],
});

/** 完整 Q8 模型（与上游 setup_native.py / evidence manifest 钉住的哈希一致）。 */
export const SOFTVOICE_FULL_MODELS: readonly PinnedFile[] = [
  softvoiceModel(
    'qwen-talker-0.6b-base-Q8_0.gguf',
    992_615_488,
    'd54dbaf10591421fa764ed630d764efa717ae40cd959bd48c66d4eb1af226426',
  ),
  softvoiceModel(
    'qwen-tokenizer-12hz-Q8_0.gguf',
    291_150_624,
    '1883beeed99348fc35e23dd225e9082f93f6f8c109330a33d935baa8acdbfd94',
  ),
];

/**
 * SoftVoice macOS（Apple Silicon + Metal）自建运行时整包：
 * 由 .github/workflows/build-softvoice-mac.yml（macos-15 arm64）从 qwentts.cpp Metal 分支构建，
 * 含 libqwen.dylib、Q8 模型与独立 Python（numpy/soundfile）。字节数与 SHA-256 取自
 * GitHub Release `softvoice-mac-v0.5.8` 的实测值（2026-12-22，Actions run 50999988325）。
 * 国内主源：ModelScope `wocwang/softvoice-for-coopanion` 根目录（同一文件镜像）；GitHub Release 及
 * 两个加速前缀作回落。下载前 `fetchVerified` 会并行探测所有来源并优先走实测最快的可连通来源。
 */
export const SOFTVOICE_MAC_RUNTIME: PinnedFile = {
  path: `softvoice-${SOFTVOICE_VERSION}-mac-arm64.tar.gz`,
  bytes: 1_254_148_512,
  sha256: 'c516e51b242980e30c92070a6a46e09c622e1ef6e9e734a33e15f17a7301adfd',
  sources: [
    `${SOFTVOICE_MS}/softvoice-${SOFTVOICE_VERSION}-mac-arm64.tar.gz`,
    ...ghParts(`https://github.com/wocwang/cortico-world-gpt-sovits-for-coopanion/releases/download/softvoice-mac-v${SOFTVOICE_VERSION}/softvoice-${SOFTVOICE_VERSION}-mac-arm64.tar.gz`),
  ],
};

/** macOS 托管运行时的字节数与 SHA-256 都回填后才算已发布；未发布时面板提示自备或自行构建。 */
export const softvoiceMacRuntimePublished = (): boolean =>
  SOFTVOICE_MAC_RUNTIME.bytes > 0 && /^[a-f0-9]{64}$/.test(SOFTVOICE_MAC_RUNTIME.sha256);

/** 首选完整包下载大小（旧流程 = 便携包 + 两模型，仅作兜底）。 */
export const SOFTVOICE_DOWNLOAD_BYTES: number = SOFTVOICE_COMPLETE_RUNTIME.bytes;
export const SOFTVOICE_LEGACY_DOWNLOAD_BYTES: number =
  SOFTVOICE_PORTABLE.bytes + SOFTVOICE_FULL_MODELS.reduce((sum, asset) => sum + asset.bytes, 0);
export const SOFTVOICE_PORTABLE_DOWNLOAD_BYTES: number = SOFTVOICE_PORTABLE.bytes;
/** 解压后完整运行时约占多少字节（面板估算可释放空间用）。 */
export const SOFTVOICE_EXTRACT_BYTES = 2_000_000_000;

/**
 * 每档用的模型版本，即 api_v2 配置里的 `version`。ROCm 档和显卡档同为 v5turbo，
 * 权重与显卡档共用，不额外下载；CPU 档用 v2ProPlus。
 */
export const TIER_MODEL: Readonly<Record<Tier, ModelVersion>> = {
  cuda: 'v5turbo',
  rocm: 'v5turbo',
  cpu: 'v2ProPlus',
};

export type ModelVersion = 'v5turbo' | 'v2ProPlus';

/** 配置里的模型版本：`auto` 跟档位走；也可以显式选一套底座。 */
export type VoiceModelSetting = 'auto' | ModelVersion;

/** 旧的自由输入框时代留下的写法（显示名、大小写、空格/连字符变体）。 */
const VOICE_MODEL_ALIASES: Readonly<Record<string, VoiceModelSetting>> = {
  auto: 'auto',
  v5turbo: 'v5turbo',
  'v5 turbo': 'v5turbo',
  v5: 'v5turbo',
  v2proplus: 'v2ProPlus',
  'v2 pro plus': 'v2ProPlus',
  'v2 pro': 'v2ProPlus',
  v2: 'v2ProPlus',
};

/**
 * 把配置里的模型版本归一成 `auto` / `v5turbo` / `v2ProPlus`。
 * 0.6.8 之前面板是手填框，用户存过 `V2 Pro Plus` 这类显示名；不归一的话
 * `MODEL_FILES['V2 Pro Plus']` 是 undefined，启动时 `baseReady()` 直接抛。
 * 认不出的值按 `auto` 处理，不让老配置把整个 World 卡死。
 */
export function normalizeVoiceModel(value: unknown): VoiceModelSetting {
  const raw = String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  return VOICE_MODEL_ALIASES[raw] ?? VOICE_MODEL_ALIASES[raw.replace(/ /g, '')] ?? 'auto';
}

/** 配置里写的值不是规范 key（需要提示一次，并在面板上按归一后的值显示）。 */
export function voiceModelNeedsNormalizing(value: unknown): boolean {
  return String(value ?? '') !== normalizeVoiceModel(value);
}

/**
 * 选定的模型版本。`auto` 按档位；CPU 档上 v5turbo 不可用（社区反馈慢到出不来，我们没有在 CPU 上实测过 v5turbo），
 * 配置里写了 v5turbo 也退回 v2ProPlus——不然用户以为换了版本，实际只是永远不出声。
 */
export function resolveModelVersion(setting: VoiceModelSetting | string, tier: Tier): ModelVersion {
  if (tier === 'cpu') return 'v2ProPlus';
  const normalized = normalizeVoiceModel(setting);
  return normalized === 'auto' ? TIER_MODEL[tier] : normalized;
}

/**
 * ROCm 运行时包漏了 NLTK 语料（cmudict / averaged_perceptron_tagger）。英文单词走 g2p_en 的
 * `nltk.pos_tag` 时会直接抛 `Resource 'cmudict' not found`，中文里夹英文就整句失败。
 * 这是一份补齐包：解压到数据目录的 `nltk_data/`，用 `NLTK_DATA` 指过去；运行时自带的就跳过。
 */
export const NLTK_ASSET: PinnedFile = {
  path: 'nltk-data.zip',
  bytes: 9_925_497,
  sha256: 'ae0f5ea4e82870a6ee3d2f366456ce67d3e7673d5c8f2c0544de2bbdbe91a96a',
  sources: [`${MS_SELF}/runtime/nltk-data.zip`],
};

/** 运行时解压后大约占多少字节（实测），面板上估算可释放空间用；精确值要递归扫几万个文件，太慢。 */
export const RUNTIME_EXTRACT_BYTES: Readonly<Record<Tier, number>> = {
  cuda: 11_300_000_000,
  // 实测：本仓打出的 ROCm 整包解压后 7,077 MiB（含四套 gfx 内核）。
  rocm: 7_420_772_352,
  cpu: 2_210_000_000,
};

/**
 * 播放时乘的增益。实测 v2ProPlus 经 api_v2 出来的峰值约 −7~−8 dBFS，乘 2 倍（+6 dB）
 * 仍留约 1 dB 余量；以前按「−27 dBFS」乘 8 倍，会把两成以上样本压进软限幅，听起来发糊。
 * V5 接近满幅，乘 1。
 */
export const OUTPUT_GAIN: Readonly<Record<ModelVersion, number>> = {
  v5turbo: 1,
  v2ProPlus: 2,
};

const MS_UP = 'https://www.modelscope.cn/models/XXXXRT/GPT-SoVITS-Pretrained/resolve/master/pretrained_models';
const HF_MIRROR_UP = 'https://hf-mirror.com/lj1995/GPT-SoVITS/resolve/main';
const HF_UP = 'https://huggingface.co/lj1995/GPT-SoVITS/resolve/main';

/** 上游两个仓库里同一路径的文件：魔搭优先，其次 hf-mirror，最后官方 HF（国内多半不通，只当兜底）。 */
const upstream = (path: string, bytes: number, sha256: string): PinnedFile => ({
  path, bytes, sha256, sources: [`${MS_UP}/${path}`, `${HF_MIRROR_UP}/${path}`, `${HF_UP}/${path}`],
});

/** 两个版本共用的文本与参考音频特征模型。 */
const SHARED: readonly PinnedFile[] = [
  upstream('s1v3.ckpt', 155284856, '87133414860ea14ff6620c483a3db5ed07b44be42e2c3fcdad65523a729a745a'),
  upstream('chinese-hubert-base/config.json', 1449, 'c3e5060a1277e0f078cc6be9da4528a605dba6ece93018981fe2c820e5c7b103'),
  upstream('chinese-hubert-base/preprocessor_config.json', 212, 'dcd684124d06722947939d41ea6ae58dbf10968c60a11a29f23ddc602c64a29b'),
  upstream('chinese-hubert-base/pytorch_model.bin', 188811417, '24164f129c66499d1346e2aa55f183250c223161ec2770c0da3d3b08cf432d3c'),
  upstream('chinese-roberta-wwm-ext-large/config.json', 963, '3d57de2fd7e80d0e5c8ff194f0bbb6baa10df7e43fc262a0cc71298a78b0a3e5'),
  upstream('chinese-roberta-wwm-ext-large/pytorch_model.bin', 651225145, 'e53a693acc59ace251d143d068096ae0d7b79e4b1b503fa84c9dcf576448c1d8'),
  upstream('chinese-roberta-wwm-ext-large/tokenizer.json', 268962, '173796956820ea27bd14f76bf28162607ff4254807e2948253eb5b46f5bb643b'),
  upstream('fast_langdetect/lid.176.bin', 131266198, '7e69ec5451bc261cc7844e49e4792a85d7f09c06789ec800fc4a44aec362764e'),
];

/** 上游魔搭仓库还没有 V5 权重：先试本扩展的魔搭仓库，再 hf-mirror，最后上游 Hugging Face。 */
const v5 = (path: string, bytes: number, sha256: string): PinnedFile => ({
  path, bytes, sha256, sources: [`${MS_OWN}/pretrained_models/${path}`, `${HF_MIRROR_UP}/${path}`, `${HF_UP}/${path}`],
});

/** 随包官模的权重与下载清单。都是 v5turbo 的 LoRA 增量，CPU 档用不了，退回底模。 */
export interface OfficialVoice {
  /** 托管权重目录下的相对路径。 */
  gpt: string;
  sovits: string;
  /** 选中这个预设时才下载的文件。 */
  files: readonly PinnedFile[];
}

/**
 * 官模按预设挑。当前为空：`xll` 改为底模 + 参考音频的零样本音色，
 * 不再随包/下载训练权重（训练版的高频质感不如底模）。
 */
export const OFFICIAL_VOICES: Readonly<Record<string, OfficialVoice>> = {};

/** 选中的预设对应的官模；`female` / `male` / 自定义音色返回 null。 */
export const officialVoice = (preset: string): OfficialVoice | null => OFFICIAL_VOICES[preset] ?? null;

/** 训练用的预训练资源：v5turbo 训练所需文件随推理权重已就位，只差 v2ProPlus 的判别器 s2D。 */
export const TRAIN_ASSETS: readonly PinnedFile[] = [
  upstream('v2Pro/s2Dv2ProPlus.pth', 126432639, '635cd84bf6f7f9b8d41c88c7106f81d782c794c61f931845214ea037b0c5bef2'),
];

export const MODEL_FILES: Readonly<Record<ModelVersion, readonly PinnedFile[]>> = {
  v5turbo: [...SHARED, v5('gsv-v5-pretrained/s2Gv5turbo.pth', 766406144, '287b32a06b7d486f5303ec520468b0728fb01aac8b0f5d86fd5455c9a1d3e022'), v5('gsv-v5-pretrained/vocoder.pth', 57761163, 'b7543c83222aa2105bb4efb56845086bc5f2eeba61243d723ffa062052b3221f')],
  v2ProPlus: [...SHARED, upstream('v2Pro/s2Gv2ProPlus.pth', 200125741, 'd42a22bbbf65fb2bbdd45ad6a66841156977db45c7aabe0a6992ff378d9c7d3b'), upstream('sv/pretrained_eres2netv2w24s4ep4.ckpt', 107528697, '4f5a0bf73c61eb41b174e1bb54e7ee3c83233892be8e0af1f187024e8e581a35')],
};

/**
 * 权重在 `pretrained_models` 目录里的相对路径。
 * 托管安装把运行时的 `GPT_SoVITS/pretrained_models` 接成指向权重目录的目录联接，所以这里是自带的底模文件名。
 */
export function weightFiles(version: ModelVersion): { t2s: string; vits: string } {
  return {
    t2s: 's1v3.ckpt',
    vits: version === 'v5turbo' ? 'gsv-v5-pretrained/s2Gv5turbo.pth' : 'v2Pro/s2Gv2ProPlus.pth',
  };
}

/** api_v2 配置里的权重路径(相对运行时根)。 */
export function weightPaths(version: ModelVersion): { t2s: string; vits: string } {
  const f = weightFiles(version);
  return {
    t2s: `GPT_SoVITS/pretrained_models/${f.t2s}`,
    vits: `GPT_SoVITS/pretrained_models/${f.vits}`,
  };
}
