/**
 * 自定义音色：名称 + 参考音频 + 台本（必填）+ 自备权重（可选，成对）。
 * 纯逻辑，方便测试;文件读写与配置持久化在 world.ts。
 */

/** config `voices` 数组的一项。`weights` 两项都空 = 用内置底模（或全局自备权重）。 */
export interface CustomVoice {
  id: string;
  name: string;
  /** 参考音频的绝对路径;文件由添加时的上传写入插件数据目录。 */
  audio: string;
  text: string;
  weights: { gpt: string; sovits: string };
}

export const emptyWeights = (): CustomVoice['weights'] => ({ gpt: '', sovits: '' });

/** 音色下拉里的「＋ 新建音色…」哨兵值;选中它就建一个未命名音色并切过去。 */
export const NEW_VOICE_PRESET = '__new__';

/** 新建出来的音色默认名，用户可在语音页改名。 */
export const UNNAMED_VOICE = '未命名音色';

export const newCustomVoiceId = (): string => `cv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/** 添加时的校验;返回中文错误列表,空数组 = 通过。`seconds` 量不出时长时为 null(交给服务端判断)。 */
export function validateCustomVoice(input: {
  name: string; text: string; gpt: string; sovits: string; seconds: number | null;
}): string[] {
  const errors: string[] = [];
  if (!input.name.trim()) errors.push('请填写音色名称。');
  if (!input.text.trim()) errors.push('请填写参考音频的台本（要和音频里说的话逐字一致）。');
  if (input.seconds !== null && (input.seconds < 3 || input.seconds > 10)) {
    errors.push(`参考音频是 ${input.seconds.toFixed(1)} 秒，GPT-SoVITS 只接受 3–10 秒。`);
  }
  const gpt = input.gpt.trim(), sovits = input.sovits.trim();
  if (!!gpt !== !!sovits) errors.push('GPT 权重与 SoVITS 权重必须成对填写，或者都不填（用内置底模）。');
  return errors;
}

/** 预设指向自定义音色时返回它;找不到（比如已删除）返回 null。 */
export function selectedCustomVoice(voices: CustomVoice[], preset: string): CustomVoice | null {
  return voices.find((v) => v.id === preset) ?? null;
}

/**
 * 一条「情绪」参考：同一音色下换一套参考音频 + 台本，用来换演法。
 * 只属于自定义音色；预设音色的情绪是随包静态表（voices.ts），不落配置。
 */
export interface VoiceEmotion {
  id: string;
  /** 外键：自定义音色 id（`cv-*`）。 */
  voice: string;
  name: string;
  /** 绝对路径，位于 `<dataDir>/voices`。 */
  audio: string;
  text: string;
}

/** 单个音色最多几条情绪：gsv 的参考缓存是全局 8 槽（基础参考也占 1 槽）。 */
export const MAX_EMOTIONS_PER_VOICE = 6;

export const newEmotionId = (): string => `em-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/** 某个自定义音色的情绪（按配置顺序）。 */
export function emotionsOf(emotions: readonly VoiceEmotion[], voiceId: string): VoiceEmotion[] {
  return emotions.filter((e) => e.voice === voiceId);
}

/**
 * 添加/编辑情绪的校验；返回中文错误列表，空数组 = 通过。
 * `existing` 是同一音色已有的情绪（编辑时用 `id` 排除自己）；`seconds` 量不出时为 null（交给服务端）。
 */
export function validateEmotion(input: {
  name: string;
  text: string;
  seconds: number | null;
  existing: readonly { id: string; name: string }[];
  id?: string;
}): string[] {
  const errors: string[] = [];
  const name = input.name.trim();
  if (!name) errors.push('请填写情绪名称。');
  else if ([...name].length > 12) errors.push('情绪名称最多 12 个字。');
  else if (input.existing.some((e) => e.id !== input.id && e.name.trim().toLowerCase() === name.toLowerCase())) {
    errors.push(`这个音色已经有叫「${name}」的情绪了。`);
  }
  if (!input.text.trim()) errors.push('请填写参考音频的台本（要和音频里说的话逐字一致）。');
  if (input.seconds !== null && (input.seconds < 3 || input.seconds > 10)) {
    errors.push(`参考音频是 ${input.seconds.toFixed(1)} 秒，GPT-SoVITS 只接受 3–10 秒。`);
  }
  return errors;
}

/** 按 id 或名字（大小写不敏感）找某个音色的情绪；找不到返回 null。 */
export function resolveEmotion(
  emotions: readonly VoiceEmotion[],
  voiceId: string,
  idOrName: string | undefined,
): VoiceEmotion | null {
  const want = (idOrName ?? '').trim().toLowerCase();
  if (!want) return null;
  return emotionsOf(emotions, voiceId).find((e) => e.id.toLowerCase() === want || e.name.trim().toLowerCase() === want) ?? null;
}

/**
 * 此刻应生效的自备权重：选中音色配了（成对的）权重就用它的，否则用全局配置。
 * 「音色管音色，权重是底座」——但官方音色（dfy / xll / female / male）例外：
 * 它们要么有自己的官模 LoRA，要么就该落在当前版本的底模上，不能继续吃上一个自备音色的全局权重，
 * 否则切回官方音色时听起来还是上一个音色（0.6.10 之前就是这样）。
 */
export function effectiveWeights(
  custom: CustomVoice | null,
  global: { gpt: string; sovits: string },
  officialPreset = false,
): { gpt: string; sovits: string } {
  if (custom && custom.weights.gpt && custom.weights.sovits) return custom.weights;
  if (officialPreset) return { gpt: '', sovits: '' };
  return global;
}
