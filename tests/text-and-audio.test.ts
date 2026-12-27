import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { INLINE_TAG_MAX, isCantonese, promptLanguageOf, spokenReceipt, speechText, synthLangFor, ttsNoKaomoji, ttsPlain, ttsSafe } from '../src/speech-text.ts';
import { isConnectionDrop, parseSpeechLang, parseWavHeader, pcmChunks, STREAMING_MODE, ttsBody } from '../src/synth.ts';

describe('切句方法', () => {
  it('用 cut2 凑句，不用 cut5（2–4 字碎片会被 api_v2 吞掉，issue #11）', () => {
    const body = ttsBody({ text: '好。晚安，我在这儿。', refAudio: 'a.wav', refText: '台本', speed: 1 });
    expect(body.text_split_method).toBe('cut2');
  });

  it('ROCm 档可以要求整句一次算、非流式返回', () => {
    const body = ttsBody({ text: '长一点的台词。', refAudio: 'a.wav', refText: '台本', speed: 1, splitMethod: 'cut0', streamingMode: 0 });
    expect(body.text_split_method).toBe('cut0');
    expect(body.streaming_mode).toBe(0);
  });

  it('连接被断开和「服务端返回 400」要区分开', () => {
    expect(isConnectionDrop('terminated')).toBe(true);
    expect(isConnectionDrop('socket hang up')).toBe(true);
    expect(isConnectionDrop('HTTP 400: tts failed')).toBe(false);
  });
});
import { applyGain, upmix } from '../src/player.ts';
import { wavBytes } from '../src/wav.ts';
import { channelWords, languageWords, qqbotWords, shareWords } from '../src/i18n.ts';
import { SOVITS_TOOL_DECLS } from '../src/tools.ts';
import { presetRefId } from '../src/voices.ts';

describe('spokenReceipt', () => {
  it('回执带上真正念出去的原文，模型才能核对气泡', () => {
    expect(spokenReceipt('今天也辛苦啦。', { ahead: 0, lang: 'zh', translated: false }))
      .toBe('Speaking. Said: "今天也辛苦啦。"');
  });

  it('排队时说明前面还有几句', () => {
    expect(spokenReceipt('好的。', { ahead: 2, lang: 'auto', translated: false }))
      .toBe('Queued after 2 line(s). Said: "好的。"');
  });

  it('翻译模式下点明这是译文，不是气泡原文', () => {
    expect(spokenReceipt('Good night.', { ahead: 0, lang: 'en', translated: true }))
      .toBe('Speaking. Said (English translation of the bubble): "Good night."');
    expect(spokenReceipt('おやすみ。', { ahead: 1, lang: 'ja', translated: true }))
      .toBe('Queued after 1 line(s). Said (Japanese translation of the bubble): "おやすみ。"');
  });

  it('中文模式即使文字不同也不叫译文（那是模型改写，得暴露出来）', () => {
    expect(spokenReceipt('短一点。', { ahead: 0, lang: 'zh', translated: true }))
      .toBe('Speaking. Said: "短一点。"');
  });
});

describe('speechText', () => {
  it('drops the bubble markup the pet parses as actions', () => {
    expect(speechText('【开心, 挥手】今天也辛苦啦!<眨眼>要不要歇一会儿?')).toBe('今天也辛苦啦!要不要歇一会儿?');
  });

  it('没有闭合的【不吞掉后半句', () => {
    expect(speechText('今天也辛苦啦，要不要【小声说')).toBe('今天也辛苦啦，要不要【小声说');
    expect(speechText('晚安【')).toBe('晚安【');
  });

  it('reads angle brackets the pet would print as text', () => {
    const long = `<${'字'.repeat(INLINE_TAG_MAX + 1)}>`;
    expect(speechText(`a ${long} b`)).toBe(`a ${long} b`);
    expect(speechText('1 < 2 and 3 > 2\n<x\ny>')).toContain('<x');
  });

  it('剥掉超长的工具调用标记，不留下参数名', () => {
    const dsml = '<｜DSML｜ parameter name="script" string="true">';
    expect(speechText(`今天也辛苦啦。${dsml}今天也辛苦啦。</text></invoke>`))
      .toBe('今天也辛苦啦。 今天也辛苦啦。');
    expect(speechText('晚安＜｜DSML｜ parameter name="x"＞')).toBe('晚安');
  });

  it('工具标记可以跨行，属性最多 200 字', () => {
    const invoke = '<invoke\n name="sovits_speak"\n parameter name="text" string="true">';
    expect(speechText(`晚安。${invoke}晚安。</text></invoke>`)).toBe('晚安。 晚安。');
  });

  it('连续闭合链整段去掉', () => {
    expect(speechText('晚安</text></invoke>')).toBe('晚安');
    expect(speechText('晚安</text></invoke></tool_calls>')).toBe('晚安');
  });

  it('正常文本里的小于号、表情不误删', () => {
    expect(speechText('a < b')).toBe('a < b');
    expect(speechText('比个心 <3')).toBe('比个心 <3');
  });

  it('只有标记时返回空串，交给合成前的空文本分支', () => {
    expect(speechText('<｜DSML｜invoke name="sovits_speak">')).toBe('');
    expect(ttsSafe(speechText('</text></invoke>'))).toBe('');
  });
});

// 服务端音素前端会把符号类字符丢掉；某段只剩符号时会用空音素段调 torch.cat 而崩。
describe('ttsSafe', () => {
  it('drops decorative symbols and emoji that crash the phoneme frontend', () => {
    expect(ttsSafe('主人晚安♡ 好梦哦★')).toBe('主人晚安 好梦哦');
    expect(ttsSafe('咕噜咕噜🐟～')).toBe('咕噜咕噜');
  });

  it('keeps letters, numbers and normal punctuation', () => {
    expect(ttsSafe('GPT-SoVITS 讲了 3 句话，对吧？')).toBe('GPT-SoVITS 讲了 3 句话，对吧？');
    expect(ttsSafe('ティード パラパパパ、ニーノ！')).toBe('ティード パラパパパ、ニーノ！');
  });

  it('leaves nothing behind for a line that is only symbols', () => {
    expect(ttsSafe('♡♡♡')).toBe('');
    // 实际链路是先 speechText 去标记，再 ttsSafe 去符号
    expect(ttsSafe(speechText('【挥手】♡'))).toBe('');
  });

  it('strips kaomoji and empty brackets without eating readable text', () => {
    // 括号里只有符号：整段去掉，清洗后没有可念字符就返回空串
    expect(ttsSafe('(´▽`)')).toBe('');
    expect(ttsSafe('(｡•́︿•̀｡)')).toBe('');
    expect(ttsSafe('「」')).toBe('');
    expect(ttsSafe('……')).toBe('');
    // 带正文：只去掉颜文字，正文照常保留
    expect(ttsSafe('明天见 (｡•́︿•̀｡)')).toBe('明天见');
    expect(ttsSafe('呜…(´▽`)')).toBe('呜…');
    // 括号里有字母/数字/汉字：不是颜文字，不能被误删
    expect(ttsSafe('(・ω・)')).toBe('(・ω・)');
    expect(ttsSafe('（揉眼睛）')).toBe('（揉眼睛）');
    expect(ttsSafe('A (B) C')).toBe('A (B) C');
    expect(ttsSafe('(1)')).toBe('(1)');
  });
});

describe('ttsNoKaomoji', () => {
  it('只去颜文字/空括号，保留其余标点', () => {
    expect(ttsNoKaomoji('明天见 (｡•́︿•̀｡)')).toBe('明天见');
    expect(ttsNoKaomoji('呜…(´▽`)')).toBe('呜…');
    expect(ttsNoKaomoji('(・ω・)')).toBe('(・ω・)');
  });
});

describe('ttsPlain', () => {
  it('drops punctuation too, keeping words only', () => {
    expect(ttsPlain('主人晚安♡ 好梦哦。')).toBe('主人晚安 好梦哦');
    expect(ttsPlain('……——')).toBe('');
  });
});

// api_v2 的 auto 用 fast_langdetect 逐段识别，"主人，" 会被认成日语，参考端音素跟着错。
describe('promptLanguageOf', () => {
  it('keeps short Chinese phrases Chinese', () => {
    expect(promptLanguageOf('主人，我想你了。')).toBe('zh');
    expect(promptLanguageOf('我不知道你在说什么。')).toBe('zh');
  });

  it('recognises Japanese kana and Latin/English references', () => {
    expect(promptLanguageOf('ティード パラパパパ ニーノ')).toBe('ja');
    expect(promptLanguageOf('こんにちは、いい天気ですね。')).toBe('ja');
    expect(promptLanguageOf('Hello there.')).toBe('en');
    expect(promptLanguageOf('你好 world')).toBe('zh');
  });

  it('粤语口语按粤语，普通话/繁体书面语不误判', () => {
    expect(promptLanguageOf('唔該晒，今日天氣好好。')).toBe('yue');
    expect(promptLanguageOf('我哋而家去食飯啦。')).toBe('yue');
    expect(promptLanguageOf('你食咗飯未呀？')).toBe('yue');
    expect(promptLanguageOf('呢個幾錢？')).toBe('yue');
    expect(promptLanguageOf('今天天气很好。')).toBe('zh');
    expect(promptLanguageOf('關係系統的設定')).toBe('zh');
  });

  it('isCantonese 只看粤语独有字词，普通汉字不算', () => {
    expect(isCantonese('冇問題')).toBe(true);
    expect(isCantonese('没关系')).toBe(false);
  });
});

// auto 档：纯中文不再交给上游猜（「主人，」「五十块」会被 fast_langdetect 判成日语）；
// 只有明确混排才原样透传 auto，由上游逐段识别、一次合成。
describe('synthLangFor', () => {
  it('纯中文行固定按中文，不再被猜成日语', () => {
    expect(synthLangFor('主人，五十块。', 'auto')).toBe('zh');
    expect(synthLangFor('好呀，五十块。', 'auto')).toBe('zh');
    expect(synthLangFor('主人，我在呢。', 'auto')).toBe('zh');
    expect(synthLangFor('一共五十块，谢谢。', 'auto')).toBe('zh');
  });

  it('中英混排按中文，英文单词由运行时保留为英文', () => {
    expect(synthLangFor('好呀 ok，等我一下。', 'auto')).toBe('zh');
    expect(synthLangFor('GPT-SoVITS 讲了三句话。', 'auto')).toBe('zh');
  });

  it('纯假名按日语、纯韩文按韩语、纯拉丁按英文', () => {
    expect(synthLangFor('こんにちは', 'auto')).toBe('ja');
    expect(synthLangFor('ティード パラパパパ', 'auto')).toBe('ja');
    expect(synthLangFor('안녕하세요', 'auto')).toBe('ko');
    expect(synthLangFor('Hello there.', 'auto')).toBe('en');
  });

  it('中日混排（假名 + 汉字）原样透传 auto，交给上游逐段合成', () => {
    expect(synthLangFor('こんにちは、主人。', 'auto')).toBe('auto');
    expect(synthLangFor('私は日本語と中文を話します。', 'auto')).toBe('auto');
  });

  it('韩文与汉字/假名混排也透传 auto', () => {
    expect(synthLangFor('안녕하세요 主人', 'auto')).toBe('auto');
    expect(synthLangFor('안녕하세요 こんにちは', 'auto')).toBe('auto');
  });

  it('粤语口语行按粤语，显式档位不被 auto 改写', () => {
    expect(synthLangFor('唔該晒，今日天氣好好。', 'auto')).toBe('yue');
    expect(synthLangFor('我哋而家去食飯啦。', 'auto')).toBe('yue');
    expect(synthLangFor('你食咗飯未呀？', 'auto')).toBe('yue');
    expect(synthLangFor('今天天气很好。', 'auto')).toBe('zh');
    expect(synthLangFor('唔該晒。', 'zh')).toBe('zh');
    expect(synthLangFor('今天天气很好。', 'yue')).toBe('yue');
  });

  it('判断不了（纯数字/符号）才交回 auto，显式档位一律不动', () => {
    expect(synthLangFor('12345', 'auto')).toBe('auto');
    expect(synthLangFor('……', 'auto')).toBe('auto');
    expect(synthLangFor('主人，五十块。', 'zh')).toBe('zh');
    expect(synthLangFor('主人，五十块。', 'ja')).toBe('ja');
    expect(synthLangFor('Hello', 'auto')).toBe('en');
  });
});

describe('parseSpeechLang', () => {
  it('识别合法语言并忽略非法值', () => {
    expect(parseSpeechLang('zh')).toBe('zh');
    expect(parseSpeechLang(' JA ')).toBe('ja');
    expect(parseSpeechLang('auto')).toBe('auto');
    expect(parseSpeechLang('fr')).toBe('fr');
    expect(parseSpeechLang('de')).toBe('de');
    expect(parseSpeechLang('xx')).toBeUndefined();
    expect(parseSpeechLang('')).toBeUndefined();
    expect(parseSpeechLang(1)).toBeUndefined();
    expect(parseSpeechLang(undefined)).toBeUndefined();
  });
});

// 语音语言决定 bot 怎么写 sovits_speak：中文照读气泡，日语/英语先翻译。
describe('languageWords', () => {
  it('tells the bot to read the chat line as-is in Chinese mode', () => {
    const w = languageWords('zh', 'zh');
    expect(w.name).toBe('中文');
    expect(w.rule).toContain('逐字相同');
    expect(w.rule).toContain('不要先用日语或英语');
  });

  it('粤语档要求逐字照读，并写成粤语口语', () => {
    const w = languageWords('zh', 'yue');
    expect(w.name).toBe('粤语');
    expect(w.rule).toContain('逐字相同');
    expect(w.rule).toContain('粤语口语');
  });

  it('tells the bot to translate the chat line in Japanese and English modes', () => {
    expect(languageWords('zh', 'ja').rule).toContain('日语翻译');
    expect(languageWords('zh', 'en').rule).toContain('英语翻译');
    expect(languageWords('en', 'ja').rule).toContain('Japanese translation');
    expect(languageWords('en', 'en').name).toBe('English');
  });

  it('配了翻译模型时改为照抄气泡原文，由插件翻译，避免拆成两轮', () => {
    const zh = languageWords('zh', 'ja', true);
    expect(zh.rule).toContain('逐字相同');
    expect(zh.rule).toContain('插件会自动');
    expect(zh.rule).not.toContain('日语翻译');
    const en = languageWords('en', 'ja', true);
    expect(en.rule).toContain('verbatim');
    expect(en.rule).toContain('this plugin translates');
  });
});

// 预设音色按语音语言换同音色的参考；没有对应语言的参考就回退默认。
describe('presetRefId', () => {
  it('picks the same voice reference for the speech language', () => {
    expect(presetRefId('dfy', 'zh')).toBe('dfy.zh');
    expect(presetRefId('dfy', 'en')).toBe('dfy.en');
    expect(presetRefId('dfy', 'ja')).toBe('dfy');
    expect(presetRefId('dfy', 'auto')).toBe('dfy');
  });

  it('falls back when a preset has no reference in that language', () => {
    expect(presetRefId('female', 'zh')).toBe('female');
    expect(presetRefId('female', 'ja')).toBe('female');
    expect(presetRefId('male', 'en')).toBe('male');
    // 没有粤语参考：退回中文参考，音素语言仍由 text_lang=yue 决定。
    expect(presetRefId('dfy', 'yue')).toBe('dfy.zh');
    expect(presetRefId('xll', 'yue')).toBe('xll.zh');
    expect(presetRefId('female', 'yue')).toBe('female');
  });

  it('ships the official xll preset in Chinese and English only', () => {
    expect(presetRefId('xll', 'zh')).toBe('xll.zh');
    expect(presetRefId('xll', 'en')).toBe('xll.en');
    expect(presetRefId('xll', 'auto')).toBe('xll.zh');
    // 没有日语参考：日语台本回退到中文参考，仍能出音
    expect(presetRefId('xll', 'ja')).toBe('xll.zh');
  });
});

/** 44 字节的单声道 PCM16 头，数据长度字段写 0(流式回应就是这样)。 */
function header(rate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36);
  return h;
}

async function* parts(buf: Buffer, sizes: number[]): AsyncGenerator<Uint8Array> {
  let at = 0;
  for (const n of sizes) { yield buf.subarray(at, at + n); at += n; }
  if (at < buf.length) yield buf.subarray(at);
}

describe('ttsBody', () => {
  const base = { text: '你好。', refAudio: 'main.wav', refText: '你好', speed: 1 };

  it('keeps a single reference: no aux paths are sent', () => {
    expect(ttsBody(base)).not.toHaveProperty('aux_ref_audio_paths');
    expect(ttsBody(base).ref_audio_path).toBe('main.wav');
  });

  it('keeps the speed factor and the streaming tier', () => {
    const body = ttsBody({ ...base, speed: 1.2 });
    expect(body.speed_factor).toBe(1.2);
    expect(body.streaming_mode).toBe(STREAMING_MODE);
    expect(body.ref_audio_path).toBe('main.wav');
  });

  it('sends the seed only when it is fixed', () => {
    expect(ttsBody(base)).not.toHaveProperty('seed');
    expect(ttsBody({ ...base, seed: -1 })).not.toHaveProperty('seed');
    expect(ttsBody({ ...base, seed: 42 }).seed).toBe(42);
    expect(ttsBody({ ...base, seed: 0 }).seed).toBe(0);
  });

  it('sends the configured text and prompt language', () => {
    expect(ttsBody(base)).toMatchObject({ text_lang: 'auto', prompt_lang: 'auto' });
    expect(ttsBody({ ...base, textLang: 'zh', promptLang: 'ja' })).toMatchObject({ text_lang: 'zh', prompt_lang: 'ja' });
  });
});

describe('pcmChunks', () => {
  it('keeps samples whole when the header and samples split at odd offsets', async () => {
    const samples = Int16Array.from({ length: 50 }, (_, i) => i * 1000 - 25000);
    const body = Buffer.concat([header(48000), Buffer.from(samples.buffer)]);
    const got: Buffer[] = [];
    for await (const c of pcmChunks(parts(body, [10, 37, 3, 9, 1]))) {
      expect(c.sampleRate).toBe(48000);
      expect(c.pcm.length % 2).toBe(0);
      got.push(c.pcm);
    }
    const all = Buffer.concat(got);
    expect(Array.from(new Int16Array(all.buffer, all.byteOffset, all.length / 2))).toEqual(Array.from(samples));
  });

  it('reads the data offset past extra chunks', () => {
    const h = header(32000);
    const list = Buffer.alloc(12); list.write('LIST', 0); list.writeUInt32LE(4, 4);
    const withList = Buffer.concat([h.subarray(0, 36), list, h.subarray(36)]);
    expect(parseWavHeader(withList)).toEqual({ sampleRate: 32000, channels: 1, dataStart: 56 });
  });
});

describe('applyGain', () => {
  it('stays inside the 16-bit range at full-scale input', () => {
    const pcm = Buffer.from(Int16Array.from([32767, -32768, 12000, -12000, 100]).buffer);
    const out = applyGain(pcm, 8);
    const v = Array.from(new Int16Array(out.buffer, out.byteOffset, 5));
    expect(v.every((x) => x >= -32768 && x <= 32767)).toBe(true);
    expect(v[4]).toBe(800);
    expect(v[0]).toBeGreaterThanOrEqual(v[2]!);
    expect(v[2]).toBeGreaterThan(24000);
  });
});

// 单声道流在立体声设备上只进左声道(10-18 操作员听出来的),播放器改为开双声道并复制样本
describe('upmix', () => {
  it('copies every mono sample to both channels in order', () => {
    const out = upmix(Buffer.from(Int16Array.from([1, -2, 300]).buffer), 2);
    expect(Array.from(new Int16Array(out.buffer, out.byteOffset, 6))).toEqual([1, 1, -2, -2, 300, 300]);
  });
});

describe('sovits_speak 声明', () => {
  it('接受 silent 参数（发给其他渠道时本机不出声）和单句 lang 参数，且只有 text 必填', () => {
    const speak = SOVITS_TOOL_DECLS.find((t) => t.name === 'sovits_speak')!;
    const params = speak.parameters as { properties: Record<string, { type: string; enum?: string[] }>; required: string[]; additionalProperties: boolean };
    expect(params.properties.silent?.type).toBe('boolean');
    expect(params.properties.lang?.type).toBe('string');
    expect(params.properties.lang?.enum).toEqual(['zh', 'ja', 'en', 'yue', 'ko', 'de', 'fr', 'es', 'it', 'ru', 'pt', 'auto']);
    expect(params.additionalProperties).toBe(false);
    expect(params.required).toEqual(['text']);
  });

  // issue #538：说明与提示词的顺序必须一致——先 sovits_speak、紧跟 pet_say，同一回复连发不等回执。
  it('说明与中英提示词都是先语音、紧跟 pet_say', () => {
    const speak = SOVITS_TOOL_DECLS.find((t) => t.name === 'sovits_speak')!;
    expect(speak.description).toContain('immediately followed by that pet_say');
    expect(speak.description).toContain('without waiting for this result');
    const zh = readFileSync(new URL('../src/ENV_PROMPT.md', import.meta.url), 'utf8');
    expect(zh).toContain('先调用 `sovits_speak`');
    expect(zh).toContain('紧接着调用 `pet_say`');
    const en = readFileSync(new URL('../src/ENV_PROMPT.en.md', import.meta.url), 'utf8');
    expect(en).toContain('call `sovits_speak` first in the same reply');
    expect(en).toContain('then call `pet_say` with that same text right after it');
  });

  // CooLink 手机端用 phone_say/phone_ask，且手机没有音频输出：这套声音只服务电脑这一边。
  it('中英提示词与工具描述都把语音限定在电脑端，手机 CooLink 不调用 sovits_speak', () => {
    const speak = SOVITS_TOOL_DECLS.find((t) => t.name === 'sovits_speak')!;
    expect(speak.description).toContain('only for computer lines shown with pet_say');
    expect(speak.description).toContain('phone_say');
    expect(speak.description).toContain('CooLink');
    const zh = readFileSync(new URL('../src/ENV_PROMPT.md', import.meta.url), 'utf8');
    expect(zh).toContain('这套声音只属于电脑这一边');
    expect(zh).toContain('CooLink');
    expect(zh).toContain('phone_say');
    expect(zh).toContain('不要调用 `sovits_speak`');
    const en = readFileSync(new URL('../src/ENV_PROMPT.en.md', import.meta.url), 'utf8');
    expect(en).toContain('This voice belongs to the computer side only');
    expect(en).toContain('CooLink');
    expect(en).toContain('phone_say');
    expect(en).toContain('do not call `sovits_speak`');
  });
});

describe('shareWords', () => {
  it('开着时给出句柄与 silent 的用法，关着时留空', () => {
    expect(shareWords('zh', true)).toContain('silent: true');
    expect(shareWords('zh', true)).toContain('[blob');
    expect(shareWords('zh', true)).toContain('qqbot_send_message');
    expect(shareWords('en', true)).toContain('silent: true');
    expect(shareWords('en', true)).toContain('qqbot_send_message');
    expect(shareWords('zh', false)).toBe('');
    expect(shareWords('en', false)).toBe('');
  });
});

describe('qqbotWords', () => {
  it('开着时点名 qqbot_send_message 的 voice，并要求先静音合成', () => {
    expect(qqbotWords('zh', true)).toContain('qqbot_send_message');
    expect(qqbotWords('zh', true)).toContain('silent: true');
    expect(qqbotWords('zh', true)).toContain('voice');
    expect(qqbotWords('en', true)).toContain('qqbot_send_message');
    expect(qqbotWords('en', true)).toContain('silent: true');
  });

  it('关着时留空，不往提示词里塞无关规则', () => {
    expect(qqbotWords('zh', false)).toBe('');
    expect(qqbotWords('en', false)).toBe('');
  });

  it('与 channelWords 各说各的工具，不互相覆盖', () => {
    expect(channelWords('zh', true)).toContain('qq_send');
    expect(channelWords('zh', true)).not.toContain('覆盖');
    expect(qqbotWords('zh', true)).not.toContain('qq_draft');
  });

  it('地址格式写清楚：c2c/OpenID 归 qqbot，纯数字归 qq_send（两个插件混用会发不出去）', () => {
    expect(qqbotWords('zh', true)).toContain('c2c:');
    expect(qqbotWords('zh', true)).toContain('qq_send');
    expect(channelWords('zh', true)).toContain('纯数字');
    expect(channelWords('en', true)).toContain('c2c:');
    expect(qqbotWords('en', true)).toContain('c2c:');
  });

  it('两份提示词模板都留了占位符', () => {
    const zh = readFileSync(new URL('../src/ENV_PROMPT.md', import.meta.url), 'utf8');
    const en = readFileSync(new URL('../src/ENV_PROMPT.en.md', import.meta.url), 'utf8');
    expect(zh).toContain('{{sovits.qqbot}}');
    expect(en).toContain('{{sovits.qqbot}}');
  });

  it('工具描述提到两条 QQ 通道', () => {
    const speak = SOVITS_TOOL_DECLS.find((t) => t.name === 'sovits_speak')!;
    expect(speak.description).toContain('qqbot_send_message');
    expect(speak.description).toContain('qq_send');
  });
});
