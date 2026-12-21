import { describe, expect, it } from 'vitest';
import { RecommendationState, nextRecommendation, priorRecommendation, RTF_ENTER_HIGH, RTF_ENTER_LOW, RTF_EXIT_HIGH, RTF_EXIT_LOW } from '../src/recommend.ts';

describe('引擎推荐的硬件先验', () => {
  it('NVIDIA / ROCm 推本地', () => {
    expect(priorRecommendation({ discreteGpu: true, gsvAvailable: false })).toEqual({ choice: 'local', prior: 'gpu', cloudHint: false });
    expect(priorRecommendation({ discreteGpu: true, gsvAvailable: true }).choice).toBe('local');
  });

  it('CPU 且有 gsv 推 gsv.cpp', () => {
    expect(priorRecommendation({ discreteGpu: false, gsvAvailable: true })).toEqual({ choice: 'gsv', prior: 'gsv', cloudHint: false });
  });

  it('CPU 无 gsv 推本地但提示云端', () => {
    expect(priorRecommendation({ discreteGpu: false, gsvAvailable: false })).toEqual({ choice: 'local', prior: 'cpu', cloudHint: true });
  });

  it('SoftVoice 可用时优先先验 SoftVoice，其余条件不变', () => {
    expect(priorRecommendation({ discreteGpu: true, gsvAvailable: true, softvoiceAvailable: true }))
      .toEqual({ choice: 'softvoice', prior: 'softvoice', cloudHint: false });
    expect(priorRecommendation({ discreteGpu: false, gsvAvailable: true, softvoiceAvailable: false }).choice).toBe('gsv');
  });
});

describe('推荐阈值的迟滞', () => {
  it('阈值按约定分开', () => {
    expect(RTF_ENTER_HIGH).toBe(.95);
    expect(RTF_EXIT_HIGH).toBe(.85);
    expect(RTF_ENTER_LOW).toBe(.6);
    expect(RTF_EXIT_LOW).toBe(.7);
  });

  it('RTF 低于 0.6 推本地；0.6–0.95 本地并建议预缓冲；高于 0.95 推 gsv / 云端', () => {
    expect(nextRecommendation('local', .5, 'gsv')).toBe('local');
    // 0.7 正好压在退出阈值上，迟滞让它留在本地；超过才切到「建议开预缓冲」。
    expect(nextRecommendation('local', .7, 'gsv')).toBe('local');
    expect(nextRecommendation('local', .71, 'gsv')).toBe('local-prebuffer');
    expect(nextRecommendation('local', .96, 'gsv')).toBe('gsv');
    expect(nextRecommendation('local', .96, 'cloud')).toBe('cloud');
  });

  it('已经在高档（gsv / 云端）时，跌到 0.85 以下才退出，避免边界抖动', () => {
    expect(nextRecommendation('gsv', .9, 'cloud')).toBe('gsv');
    expect(nextRecommendation('gsv', .84, 'cloud')).toBe('local-prebuffer');
    expect(nextRecommendation('cloud', .59, 'gsv')).toBe('local');
  });

  it('本地与预缓冲之间也分进入 / 退出阈值', () => {
    expect(nextRecommendation('local', .68, 'gsv')).toBe('local');
    expect(nextRecommendation('local', .71, 'gsv')).toBe('local-prebuffer');
    expect(nextRecommendation('local-prebuffer', .65, 'gsv')).toBe('local-prebuffer');
    expect(nextRecommendation('local-prebuffer', .59, 'gsv')).toBe('local');
  });

  it('SoftVoice：快于阈值维持；高于 0.95 才降级到 alt（gsv 或云端），不经预缓冲档', () => {
    expect(nextRecommendation('softvoice', .5, 'gsv')).toBe('softvoice');
    expect(nextRecommendation('softvoice', .95, 'gsv')).toBe('softvoice');
    expect(nextRecommendation('softvoice', .96, 'gsv')).toBe('gsv');
    expect(nextRecommendation('softvoice', .96, 'cloud')).toBe('cloud');
    expect(nextRecommendation('local', .96, 'softvoice')).toBe('softvoice');
    expect(nextRecommendation('local-prebuffer', .96, 'softvoice')).toBe('softvoice');
  });
});

describe('一次会话最多改一次建议', () => {
  it('先验只在第一次 seed，之后不覆盖；实测只改一次并锁定', () => {
    const state = new RecommendationState();
    // 先验 CPU 无 gsv：本地
    expect(state.seed({ choice: 'local', prior: 'cpu', cloudHint: true })).toBe('local');
    // 第一次实测很慢：改到云端
    expect(state.observe(1.2, 'cloud')).toBe('cloud');
    expect(state.isMeasured).toBe(true);
    // 后面更快也不再改（会话内锁定）
    expect(state.observe(.3, 'gsv')).toBe('cloud');
    expect(state.observe(.99, 'gsv')).toBe('cloud');
  });

  it('实测与先验一致时也算改过一次，后面不再变', () => {
    const state = new RecommendationState();
    state.seed({ choice: 'local', prior: 'gpu', cloudHint: false });
    expect(state.observe(.4, 'gsv')).toBe('local');
    expect(state.observe(1.5, 'gsv')).toBe('local');
  });

  it('reset 后重新按先验 seed 并允许再次实测', () => {
    const state = new RecommendationState();
    expect(state.seed({ choice: 'softvoice', prior: 'softvoice', cloudHint: false })).toBe('softvoice');
    expect(state.observe(1.2, 'gsv')).toBe('gsv');
    expect(state.isMeasured).toBe(true);
    state.reset();
    expect(state.choice).toBeNull();
    expect(state.isMeasured).toBe(false);
    expect(state.seed({ choice: 'local', prior: 'gpu', cloudHint: false })).toBe('local');
    expect(state.observe(.4, 'gsv')).toBe('local');
  });
});
