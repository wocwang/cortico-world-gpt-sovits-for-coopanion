/**
 * 本地合成的实测性能窗口：最近几句的合成墙钟 / 音频时长（RTF）与首包延迟。
 *
 * 只收「非冷启动、没走过重试、未被打断」的完整整句，避免把服务刚起时的加载时间
 * 或失败重试算进来。silent / 交付句也照收：计时只包住合成流本身，下游播放/交付在
 * 计时之后，混进来不会虚增 RTF；排除它们会让只走 QQ 或交付渠道的用户永远凑不满样本。
 * 统计只存在内存里，不进 `config.json`。
 */

/** 窗口最多留几句；再老的单句说明不了当下的速度。 */
export const RTF_WINDOW_LINES = 8;

/** 窗口最多覆盖多少音频（毫秒）；长句很多时按音频截断。 */
export const RTF_WINDOW_AUDIO_MS = 60_000;

/** 至少这么多句才下结论，避免第一两句抖动就改推荐。 */
export const RTF_MIN_LINES = 3;

/** 一句可用的实测样本。 */
export interface RtfSample {
  /** 请求开始到最后一个音频块到达的墙钟（毫秒）。 */
  synthMs: number;
  /** 这一句的音频时长（毫秒）。 */
  audioMs: number;
  /** 请求开始到第一个音频块到达的延迟（毫秒）。 */
  firstMs: number;
  /** 这一句的字符数，用来估预缓冲门槛。 */
  chars: number;
}

/** 窗口汇总。`samples < RTF_MIN_LINES` 时只算「正在收集」，不给结论。 */
export interface RtfSummary {
  samples: number;
  audioMs: number;
  /** 按音频加权的 RTF = 合成墙钟总和 / 音频时长总和。 */
  rtf: number;
  /** 各句 RTF 的中位数，抖动大的机器上更稳。 */
  medianRtf: number;
  /** 平均首包延迟（毫秒）。 */
  firstMs: number;
  /** 平均每字音频秒数，预缓冲门槛用。 */
  secondsPerChar: number;
  ready: boolean;
}

/** 这句话该不该进实测窗口。 */
export function shouldRecordRtf(opts: {
  coldStart: boolean;
  retried: boolean;
  aborted: boolean;
  cacheHit?: boolean;
  firstMs: number;
  synthMs: number;
  audioMs: number;
}): boolean {
  if (opts.coldStart || opts.retried || opts.aborted || opts.cacheHit) return false;
  return opts.firstMs > 0 && opts.synthMs > 0 && opts.audioMs > 0;
}

/** 滑动窗口：最多 `RTF_WINDOW_LINES` 句、最多 `RTF_WINDOW_AUDIO_MS` 音频。 */
export class RtfWindow {
  private samples: RtfSample[] = [];

  add(sample: RtfSample): void {
    if (!(sample.synthMs > 0) || !(sample.audioMs > 0) || !(sample.firstMs > 0) || !(sample.chars > 0)) return;
    this.samples.push(sample);
    this.trim();
  }

  reset(): void {
    this.samples = [];
  }

  private trim(): void {
    if (this.samples.length > RTF_WINDOW_LINES) this.samples = this.samples.slice(-RTF_WINDOW_LINES);
    let audioMs = this.samples.reduce((sum, sample) => sum + sample.audioMs, 0);
    // 至少留一句：单句比 60 秒还长时也仍然算一个样本，只是窗口退化成 1 句。
    while (this.samples.length > 1 && audioMs > RTF_WINDOW_AUDIO_MS) {
      audioMs -= this.samples[0]!.audioMs;
      this.samples.shift();
    }
  }

  summary(): RtfSummary | null {
    if (!this.samples.length) return null;
    const audioMs = this.samples.reduce((sum, sample) => sum + sample.audioMs, 0);
    const synthMs = this.samples.reduce((sum, sample) => sum + sample.synthMs, 0);
    const chars = this.samples.reduce((sum, sample) => sum + sample.chars, 0);
    const firstMs = this.samples.reduce((sum, sample) => sum + sample.firstMs, 0) / this.samples.length;
    const perLine = this.samples.map((sample) => sample.synthMs / sample.audioMs).sort((a, b) => a - b);
    const mid = Math.floor(perLine.length / 2);
    const medianRtf = perLine.length % 2
      ? perLine[mid]!
      : (perLine[mid - 1]! + perLine[mid]!) / 2;
    return {
      samples: this.samples.length,
      audioMs,
      rtf: synthMs / audioMs,
      medianRtf,
      firstMs,
      secondsPerChar: chars > 0 ? audioMs / 1000 / chars : 0,
      ready: this.samples.length >= RTF_MIN_LINES,
    };
  }
}
