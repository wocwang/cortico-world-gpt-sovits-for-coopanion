import { describe, expect, it } from 'vitest';
import { RTF_MIN_LINES, RTF_WINDOW_AUDIO_MS, RTF_WINDOW_LINES, RtfWindow, shouldRecordRtf } from '../src/rtf-stats.ts';

const sample = (synthMs: number, audioMs: number, firstMs = 200, chars = 10) => ({ synthMs, audioMs, firstMs, chars });

describe('RTF 滑动窗口', () => {
  it('最多保留 8 句，老样本先丢', () => {
    const w = new RtfWindow();
    for (let i = 0; i < 12; i++) w.add(sample(1000, 1000));
    expect(w.summary()?.samples).toBe(RTF_WINDOW_LINES);
  });

  it('音频超过 60 秒时按音频截断，但至少留一句', () => {
    const w = new RtfWindow();
    w.add(sample(1000, 30_000));
    w.add(sample(1000, 30_000));
    w.add(sample(1000, 30_000));
    expect(w.summary()?.audioMs).toBeLessThanOrEqual(RTF_WINDOW_AUDIO_MS);
    // 第三句进来后两句刚好 60 秒，不再多留。
    expect(w.summary()?.samples).toBe(2);

    const long = new RtfWindow();
    long.add(sample(1000, 90_000));
    expect(long.summary()?.samples).toBe(1);
  });

  it('按音频加权算 RTF，并给出中位数与首包均值', () => {
    const w = new RtfWindow();
    w.add(sample(2000, 1000, 100)); // RTF 2
    w.add(sample(500, 1000, 300)); // RTF .5
    w.add(sample(1000, 2000, 500)); // RTF .5，音频更长
    const s = w.summary()!;
    // 合成总和 3500 / 音频总和 4000
    expect(s.rtf).toBeCloseTo(3500 / 4000, 5);
    expect(s.medianRtf).toBe(.5);
    expect(s.firstMs).toBeCloseTo(300, 5);
    expect(s.secondsPerChar).toBeCloseTo(4000 / 1000 / 30, 5);
  });

  it('至少 3 句才 ready，前两句只算收集中', () => {
    const w = new RtfWindow();
    w.add(sample(1000, 1000));
    w.add(sample(1000, 1000));
    expect(w.summary()?.ready).toBe(false);
    expect(w.summary()?.samples).toBe(2);
    w.add(sample(1000, 1000));
    expect(w.summary()?.ready).toBe(true);
    expect(RTF_MIN_LINES).toBe(3);
  });

  it('reset 清空窗口', () => {
    const w = new RtfWindow();
    w.add(sample(1000, 1000));
    w.reset();
    expect(w.summary()).toBeNull();
  });
});

describe('实测样本排除规则', () => {
  const ok = { silent: false, deliver: false, coldStart: false, retried: false, aborted: false, firstMs: 100, synthMs: 1000, audioMs: 1000 };

  it('只收本机外放、非交付、非冷启动、没重试、未打断的整句', () => {
    expect(shouldRecordRtf(ok)).toBe(true);
  });

  it('silent / 交付句 / 冷启动首句 / 走过重试 / 被打断都排除', () => {
    expect(shouldRecordRtf({ ...ok, silent: true })).toBe(false);
    expect(shouldRecordRtf({ ...ok, deliver: true })).toBe(false);
    expect(shouldRecordRtf({ ...ok, coldStart: true })).toBe(false);
    expect(shouldRecordRtf({ ...ok, retried: true })).toBe(false);
    expect(shouldRecordRtf({ ...ok, aborted: true })).toBe(false);
  });

  it('没有首包或没有音频的句子不算样本', () => {
    expect(shouldRecordRtf({ ...ok, firstMs: 0 })).toBe(false);
    expect(shouldRecordRtf({ ...ok, audioMs: 0 })).toBe(false);
    expect(shouldRecordRtf({ ...ok, synthMs: 0 })).toBe(false);
  });
});
