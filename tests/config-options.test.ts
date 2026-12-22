import { describe, expect, it } from 'vitest';
import { AUDIO_BACKEND_OPTIONS, configGroups, GPT_SOVITS_DEFAULTS, GSV_LEAD_MAX_MS, LOCAL_BACKEND_OPTIONS, VRAM_CAP_DEFAULT_GB, VRAM_CAP_MAX_GB, MODEL_VERSION_OPTIONS, PLAYBACK_LEAD_MAX, SOFTVOICE_HEAD_TRIM_DEFAULT, SOFTVOICE_HEAD_TRIM_MAX, SOFTVOICE_PAD_DEFAULT, SOFTVOICE_PAD_MAX, TEXT_LANGUAGE_OPTIONS, TIER_OPTIONS, VOICE_OPTIONS, localBackendOptions, normalizeLocalBackend, normalizeSoftvoiceGate, normalizeSoftvoiceHeadTrim, normalizeSoftvoicePad } from '../src/config.ts';
import { panelOptionsFor } from '../src/world.ts';
import { STREAMING_MODE, streamingModeFor } from '../src/synth.ts';

describe('配置页的 x-options（下拉选项）', () => {
  it('模型版本给三项，与 schema 的 enum 一致', () => {
    const options = panelOptionsFor(MODEL_VERSION_OPTIONS, 'zh');
    expect(options?.map((option) => option.value)).toEqual(['auto', 'v5turbo', 'v2ProPlus']);
    expect(options?.every((option) => option.label.length > 0)).toBe(true);
  });

  it('音频后端在 Windows 给四项（含系统播放器）、其他平台只给自动', () => {
    const options = panelOptionsFor(AUDIO_BACKEND_OPTIONS, 'zh');
    expect(options?.map((option) => option.value)).toEqual(
      process.platform === 'win32' ? ['auto', 'wasapi', 'directsound', 'system'] : ['auto'],
    );
  });

  it('语音语言有粤语（直接照读）选项', () => {
    const options = panelOptionsFor(TEXT_LANGUAGE_OPTIONS, 'zh');
    expect(options?.map((option) => option.value)).toEqual(['auto', 'zh', 'yue', 'en', 'ja']);
    expect(options?.some((option) => option.label.includes('粤语'))).toBe(true);
  });

  it('推理档与音色也都有选项，不再退化成输入框', () => {
    expect(panelOptionsFor(TIER_OPTIONS, 'zh')?.map((option) => option.value)).toContain('cpu');
    const voices = panelOptionsFor(VOICE_OPTIONS, 'zh');
    expect(voices?.length).toBeGreaterThan(0);
    expect(voices?.some((option) => option.value === 'dfy')).toBe(true);
  });

  it('没登记的 kind 返回 undefined（渲染成输入框是合理的）', () => {
    expect(panelOptionsFor('worlds.gpt-sovits:nope', 'zh')).toBeUndefined();
  });

  it('播放预缓冲默认关闭，范围与默认值一致（老配置不动就是老行为）', () => {
    expect(GPT_SOVITS_DEFAULTS.playbackLead).toBe(0);
    const field = configGroups('zh')
      .find((group) => group.id.endsWith(':output'))
      ?.schema.properties['worlds.gpt-sovits.playbackLead'] as { type?: string; minimum?: number; maximum?: number } | undefined;
    expect(field?.type).toBe('number');
    expect(field?.minimum).toBe(0);
    expect(field?.maximum).toBe(PLAYBACK_LEAD_MAX);
  });

  it('关闭流式输出默认关闭，默认仍是 streaming_mode=3；打开后整句返回', () => {
    expect(GPT_SOVITS_DEFAULTS.streamingOff).toBe(false);
    expect(streamingModeFor(undefined, false)).toBe(STREAMING_MODE);
    expect(streamingModeFor(false, false)).toBe(3);
    expect(streamingModeFor(true, false)).toBe(0);
    // ROCm 档本来就用 0，与开关无关。
    expect(streamingModeFor(false, true)).toBe(0);
  });

  it('引擎推荐默认显示，配置页留了恢复开关', () => {
    expect(GPT_SOVITS_DEFAULTS.recommendHints).toBe(true);
    const field = configGroups('zh')
      .find((group) => group.id.endsWith(':output'))
      ?.schema.properties['worlds.gpt-sovits.recommendHints'] as { type?: string } | undefined;
    expect(field?.type).toBe('boolean');
  });

  it('显存上限默认 10GB（0 为不限），范围 0–64 GB', () => {
    expect(GPT_SOVITS_DEFAULTS.maxVramGb).toBe(VRAM_CAP_DEFAULT_GB);
    expect(VRAM_CAP_DEFAULT_GB).toBe(10);
    const field = configGroups('zh')
      .find((group) => group.id.endsWith(':service'))
      ?.schema.properties['worlds.gpt-sovits.maxVramGb'] as { type?: string; minimum?: number; maximum?: number } | undefined;
    expect(field?.type).toBe('number');
    expect(field?.minimum).toBe(0);
    expect(field?.maximum).toBe(VRAM_CAP_MAX_GB);
  });

  it('gsv 播放预缓冲默认 800ms，范围 0–2000', () => {
    expect(GPT_SOVITS_DEFAULTS.gsvLeadMs).toBe(800);
    const field = configGroups('zh')
      .find((group) => group.id.endsWith(':output'))
      ?.schema.properties['worlds.gpt-sovits.gsvLeadMs'] as { type?: string; minimum?: number; maximum?: number } | undefined;
    expect(field?.type).toBe('number');
    expect(field?.minimum).toBe(0);
    expect(field?.maximum).toBe(GSV_LEAD_MAX_MS);
  });

  it('本地后端默认 PyTorch，选项按平台过滤，schema enum 含 SoftVoice', () => {
    expect(GPT_SOVITS_DEFAULTS.localBackend).toBe('torch');
    expect(localBackendOptions('zh', 'win32', 'x64').map((option) => option.value)).toEqual(['torch', 'gsv-cpp', 'softvoice']);
    expect(localBackendOptions('zh', 'darwin', 'arm64').map((option) => option.value)).toEqual(['torch', 'gsv-cpp', 'softvoice']);
    expect(localBackendOptions('zh', 'darwin', 'x64').map((option) => option.value)).toEqual(['torch', 'gsv-cpp']);
    expect(localBackendOptions('zh', 'linux', 'arm64').map((option) => option.value)).toEqual(['torch', 'gsv-cpp']);
    const supported = process.platform === 'win32' || (process.platform === 'darwin' && process.arch === 'arm64');
    expect(panelOptionsFor(LOCAL_BACKEND_OPTIONS, 'zh')?.map((option) => option.value))
      .toEqual(supported ? ['torch', 'gsv-cpp', 'softvoice'] : ['torch', 'gsv-cpp']);
    const props = configGroups('zh').flatMap((group) => Object.entries(group.schema.properties ?? {}));
    const field = props.find(([key]) => key === 'worlds.gpt-sovits.localBackend')?.[1] as { enum?: string[] } | undefined;
    expect(field?.enum).toEqual(['torch', 'gsv-cpp', 'softvoice']);
  });

  it('SoftVoice 配置字段有 P2 fast 默认值、范围校验与非法值归一', () => {
    expect(GPT_SOVITS_DEFAULTS.softvoiceDir).toBe('');
    expect(GPT_SOVITS_DEFAULTS.softvoiceVoiceId).toBe('');
    expect(GPT_SOVITS_DEFAULTS.softvoiceRefPadFrames).toBe(SOFTVOICE_PAD_DEFAULT);
    expect(GPT_SOVITS_DEFAULTS.softvoiceRefPadFrames).toBe(8);
    expect(GPT_SOVITS_DEFAULTS.softvoiceFlashAttention).toBe(true);
    expect(GPT_SOVITS_DEFAULTS.softvoiceCache).toBe(true);
    expect(GPT_SOVITS_DEFAULTS.softvoiceGateMode).toBe('fast');
    expect(GPT_SOVITS_DEFAULTS.softvoiceHeadTrimMs).toBe(SOFTVOICE_HEAD_TRIM_DEFAULT);

    expect(normalizeLocalBackend('softvoice')).toBe('softvoice');
    expect(normalizeLocalBackend('nope')).toBe('torch');
    expect(normalizeSoftvoicePad(-5)).toBe(0);
    expect(normalizeSoftvoicePad(99)).toBe(SOFTVOICE_PAD_MAX);
    expect(normalizeSoftvoicePad('bad')).toBe(SOFTVOICE_PAD_DEFAULT);
    expect(normalizeSoftvoiceHeadTrim(-1)).toBe(0);
    expect(normalizeSoftvoiceHeadTrim(999)).toBe(SOFTVOICE_HEAD_TRIM_MAX);
    expect(normalizeSoftvoiceGate('stable')).toBe('stable');
    expect(normalizeSoftvoiceGate('fast')).toBe('fast');
    expect(normalizeSoftvoiceGate('nope')).toBe('fast');

    const props = configGroups('zh').flatMap((group) => Object.entries(group.schema.properties ?? {}));
    const service = (key: string) => props.find(([k]) => k === `worlds.gpt-sovits.${key}`)?.[1] as { type?: string; minimum?: number; maximum?: number; enum?: string[] } | undefined;
    expect(service('softvoiceDir')?.type).toBe('string');
    expect(service('softvoiceRefPadFrames')).toMatchObject({ type: 'number', minimum: 0, maximum: 16 });
    expect(service('softvoiceFlashAttention')?.type).toBe('boolean');
    expect(service('softvoiceCache')?.type).toBe('boolean');
    expect(service('softvoiceGateMode')?.enum).toEqual(['fast', 'stable']);
    expect(service('softvoiceHeadTrimMs')).toMatchObject({ type: 'number', minimum: 0, maximum: 40 });
    // 音色由面板音色列表管理，不直接暴露成普通配置下拉/文本字段。
    expect(props.some(([k]) => k === 'worlds.gpt-sovits.softvoiceVoiceId')).toBe(false);
  });

  it('云端服务商默认空（老配置按地址推断），区域默认 eastus，GroupId 默认空', () => {
    expect(GPT_SOVITS_DEFAULTS.cloudProvider).toBe('');
    expect(GPT_SOVITS_DEFAULTS.cloudRegion).toBe('eastus');
    expect(GPT_SOVITS_DEFAULTS.cloudGroupId).toBe('');
    const props = configGroups('zh').flatMap((group) => Object.entries(group.schema.properties ?? {}));
    const provider = props.find(([key]) => key === 'worlds.gpt-sovits.cloudProvider')?.[1] as { enum?: string[] } | undefined;
    expect(provider?.enum).toContain('breeze');
    expect(provider?.enum).toContain('azure');
  });
});
