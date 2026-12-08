/**
 * 引擎推荐：只用实测 RTF 或硬件先验给建议，绝不自动切换引擎。
 *
 * 阈值带迟滞：进入高档（gsv / 云端）用 0.95，退出用 0.85；进入「本地」用 0.6，
 * 退出用 0.7。这样 RTF 在边界附近抖动时不会来回改建议。一次会话最多从先验
 * 改一次到实测结果，之后锁定。
 */

/** 推荐档：本地、本地但建议开预缓冲、gsv.cpp、云端。 */
export type RecommendChoice = 'local' | 'local-prebuffer' | 'gsv' | 'cloud';

/** 实测推荐阈值（进入 / 退出分开，构成迟滞）。 */
export const RTF_ENTER_HIGH = 0.95;
export const RTF_EXIT_HIGH = 0.85;
export const RTF_ENTER_LOW = 0.6;
export const RTF_EXIT_LOW = 0.7;

/** 硬件先验：有独立显卡推本地；CPU 且 gsv 可用推 gsv；否则本地但提示云端。 */
export interface HardwarePrior {
  discreteGpu: boolean;
  gsvAvailable: boolean;
}

export interface PriorRecommendation {
  choice: RecommendChoice;
  /** 显示用的先验类别：gpu / gsv / cpu。 */
  prior: 'gpu' | 'gsv' | 'cpu';
  /** CPU 且没有 gsv：本地仍是先验，但要提示云端可选。 */
  cloudHint: boolean;
}

export function priorRecommendation(hw: HardwarePrior): PriorRecommendation {
  if (hw.discreteGpu) return { choice: 'local', prior: 'gpu', cloudHint: false };
  if (hw.gsvAvailable) return { choice: 'gsv', prior: 'gsv', cloudHint: false };
  return { choice: 'local', prior: 'cpu', cloudHint: true };
}

/**
 * 按实测 RTF 从当前推荐挪到下一档；`alt` 是「本机偏慢时该推什么」（gsv 或云端）。
 * 阈值分开，避免在边界上抖动。
 */
export function nextRecommendation(current: RecommendChoice, rtf: number, alt: RecommendChoice): RecommendChoice {
  const high = current === 'gsv' || current === 'cloud';
  if (high) {
    if (rtf > RTF_EXIT_HIGH) return current;
    return rtf < RTF_ENTER_LOW ? 'local' : 'local-prebuffer';
  }
  if (rtf > RTF_ENTER_HIGH) return alt;
  if (current === 'local') return rtf > RTF_EXIT_LOW ? 'local-prebuffer' : 'local';
  // 当前是 local-prebuffer：低于进入阈值才回本地。
  return rtf < RTF_ENTER_LOW ? 'local' : 'local-prebuffer';
}

/** 一次会话的推荐状态：先验 → 实测最多改一次，然后锁定。 */
export class RecommendationState {
  private current: RecommendChoice | null = null;
  private measured = false;

  get choice(): RecommendChoice | null {
    return this.current;
  }

  get isMeasured(): boolean {
    return this.measured;
  }

  /** 用先验初始化；已有状态时不覆盖。 */
  seed(prior: PriorRecommendation): RecommendChoice {
    this.current ??= prior.choice;
    return this.current;
  }

  /** 有足够实测且还没改过时，按阈值挪一次并锁定；返回最终推荐。 */
  observe(rtf: number, alt: RecommendChoice): RecommendChoice {
    if (this.current === null) throw new Error('recommendation is not seeded');
    if (!this.measured) {
      this.current = nextRecommendation(this.current, rtf, alt);
      this.measured = true;
    }
    return this.current;
  }
}
