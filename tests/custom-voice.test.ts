import { describe, expect, it } from 'vitest';
import {
  emotionsOf, effectiveWeights, newCustomVoiceId, newEmotionId, resolveEmotion, selectedCustomVoice,
  validateCustomVoice, validateEmotion, type CustomVoice, type VoiceEmotion,
} from '../src/custom-voice.ts';

const voice = (patch: Partial<CustomVoice> = {}): CustomVoice => ({
  id: 'cv-1', name: '测试', audio: 'D:\\v\\cv-1.wav', text: '你好', weights: { gpt: '', sovits: '' }, ...patch,
});

describe('自定义音色', () => {
  it('名称、台本、音频时长都合规时通过', () => {
    expect(validateCustomVoice({ name: '大肥鱼', text: '你好', gpt: '', sovits: '', seconds: 5.2 })).toEqual([]);
  });

  it('名称与台本必填', () => {
    const problems = validateCustomVoice({ name: '  ', text: '', gpt: '', sovits: '', seconds: 5 });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('名称');
    expect(problems[1]).toContain('台本');
  });

  it('音频时长超出 3–10 秒要说明', () => {
    const problems = validateCustomVoice({ name: 'x', text: 'y', gpt: '', sovits: '', seconds: 12.4 });
    expect(problems.join()).toContain('12.4 秒');
  });

  it('量不出时长时不拦(交给服务端)', () => {
    expect(validateCustomVoice({ name: 'x', text: 'y', gpt: '', sovits: '', seconds: null })).toEqual([]);
  });

  it('权重必须成对：只填一个要报', () => {
    const onlyGpt = validateCustomVoice({ name: 'x', text: 'y', gpt: 'a.ckpt', sovits: '', seconds: 5 });
    const onlySovits = validateCustomVoice({ name: 'x', text: 'y', gpt: '', sovits: 'b.pth', seconds: 5 });
    expect(onlyGpt.join()).toContain('成对');
    expect(onlySovits.join()).toContain('成对');
    expect(validateCustomVoice({ name: 'x', text: 'y', gpt: 'a.ckpt', sovits: 'b.pth', seconds: 5 })).toEqual([]);
  });

  it('按 id 选中，找不到返回 null', () => {
    const list = [voice(), voice({ id: 'cv-2', name: '另一个' })];
    expect(selectedCustomVoice(list, 'cv-2')?.name).toBe('另一个');
    expect(selectedCustomVoice(list, 'nope')).toBeNull();
  });

  it('权重联动：音色配了成对权重就用它的，否则用全局', () => {
    const plain = voice();
    const weighted = voice({ id: 'cv-2', weights: { gpt: 'a.ckpt', sovits: 'b.pth' } });
    const global = { gpt: 'g.ckpt', sovits: 's.pth' };
    expect(effectiveWeights(plain, global)).toEqual(global);
    expect(effectiveWeights(weighted, global)).toEqual(weighted.weights);
    // 半填的音色权重不生效(校验层已拦，这里兜底)
    expect(effectiveWeights(voice({ weights: { gpt: 'a.ckpt', sovits: '' } }), global)).toEqual(global);
    expect(effectiveWeights(null, global)).toEqual(global);
  });

  it('官方音色不继承全局自备权重：切回 dfy/xll 时落回它自己的官模或底模', () => {
    const global = { gpt: 'g.ckpt', sovits: 's.pth' };
    expect(effectiveWeights(null, global, true)).toEqual({ gpt: '', sovits: '' });
    // 自定义音色自己的权重仍然优先
    const weighted = voice({ id: 'cv-2', weights: { gpt: 'a.ckpt', sovits: 'b.pth' } });
    expect(effectiveWeights(weighted, global, true)).toEqual(weighted.weights);
  });

  it('id 唯一且带 cv- 前缀', () => {
    const a = newCustomVoiceId(), b = newCustomVoiceId();
    expect(a).toMatch(/^cv-/);
    expect(a).not.toBe(b);
  });
});

const emotion = (patch: Partial<VoiceEmotion> = {}): VoiceEmotion => ({
  id: 'em-1', voice: 'cv-1', name: '开心', audio: 'D:\\v\\em-1.wav', text: '今天真开心', ...patch,
});

describe('情绪参考', () => {
  it('名称与台本必填，名称最多 12 字', () => {
    expect(validateEmotion({ name: '  ', text: '', seconds: 5, existing: [] })).toHaveLength(2);
    expect(validateEmotion({ name: '一二三四五六七八九十一二三', text: 'x', seconds: 5, existing: [] }).join()).toContain('12');
    expect(validateEmotion({ name: '开心', text: '今天真开心', seconds: 5, existing: [] })).toEqual([]);
  });

  it('同一音色内不能重名（大小写不敏感），编辑时排除自己', () => {
    const existing = [{ id: 'em-1', name: 'Happy' }];
    expect(validateEmotion({ name: 'happy', text: 'x', seconds: 5, existing }).join()).toContain('已经有');
    expect(validateEmotion({ name: 'happy', text: 'x', seconds: 5, existing, id: 'em-1' })).toEqual([]);
  });

  it('音频时长超出 3–10 秒要说明，量不出时交给服务端', () => {
    expect(validateEmotion({ name: 'x', text: 'y', seconds: 12.4, existing: [] }).join()).toContain('12.4 秒');
    expect(validateEmotion({ name: 'x', text: 'y', seconds: null, existing: [] })).toEqual([]);
  });

  it('按音色隔离并按 id/名字解析', () => {
    const list = [emotion(), emotion({ id: 'em-2', voice: 'cv-2', name: '难过' })];
    expect(emotionsOf(list, 'cv-1').map((e) => e.id)).toEqual(['em-1']);
    expect(resolveEmotion(list, 'cv-1', 'em-1')?.name).toBe('开心');
    expect(resolveEmotion(list, 'cv-1', '开心')?.id).toBe('em-1');
    expect(resolveEmotion(list, 'cv-1', '难过')).toBeNull();
    expect(resolveEmotion(list, 'cv-1', '  ')).toBeNull();
  });

  it('情绪 id 唯一且带 em- 前缀', () => {
    const a = newEmotionId(), b = newEmotionId();
    expect(a).toMatch(/^em-/);
    expect(a).not.toBe(b);
  });
});
