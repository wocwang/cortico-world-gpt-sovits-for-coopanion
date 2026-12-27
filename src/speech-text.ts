/**
 * 从 `pet_say` 写法的台词里取出要念的文字：去掉 `【动作】` 与 `<动作>` 标记、Markdown 强调符号。
 * 普通短标记的认法与桌宠 World 的 `parseScript` 一致：尖括号里超过 INLINE_TAG_MAX 字或换行的不算标记，原样念；
 * 工具调用语法（`<｜DSML｜ …>`、`<invoke …>`、`</text></invoke>` 等）不设这个上限，整段剥掉，避免被念出来。
 */
import type { SpeechLang } from './synth.ts';

/** 与桌宠 World `script.ts` 的同名常量一致。 */
export const INLINE_TAG_MAX = 32;

/**
 * 模型把工具调用语法当正文塞进 `text` 时整段剥掉；这些标记不受 `INLINE_TAG_MAX` 限制。
 * 只认「明显是标记」的形状，`a < b`、`<3`、跨行的 `<x\ny>` 这类正文不动。
 */
const TOOL_MARKUP: readonly RegExp[] = [
  // <｜DSML｜ …> / ＜｜DSML｜ …＞：全角竖线标记，可跨行，内部最多 200 字。
  /[<＜]｜[^<>＜＞]{0,200}[>＞]/g,
  // <invoke …> / <parameter …> / <text> / <tool_calls …> 等工具语法及其闭合标签，可跨行。
  /[<＜]\/?(?:invoke|parameter|text|tool_calls?|tool_use|function_calls?|dsml|antml)(?:\s[^<>＜＞]{0,200})?[>＞]/gi,
  // 其他字母开头的标签（HTML/XML 风格）：属性只认同一行，避免吞掉「<x\ny>」这种正文。
  /[<＜]\/?[A-Za-z][\w:.-]*(?:[ \t][^<>＜＞]{0,200})?[>＞]/g,
];

/** 先剥工具语法，再交给下面的短标记规则；替换成空格，免得两个词粘在一起。 */
function stripToolMarkup(script: string): string {
  return TOOL_MARKUP.reduce((text, re) => text.replace(re, ' '), script);
}

export function speechText(script: string): string {
  const text = stripToolMarkup(script);
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '【') {
      const end = text.indexOf('】', i + 1);
      // 没有闭合的【不是动作标记：以前这里直接 break，把后半句整段吞掉（听起来就是「只念了前半句」）。
      if (end < 0) { out += ch; i++; continue; }
      out += ' ';
      i = end + 1;
      continue;
    }
    if (ch === '<' || ch === '＜') {
      const end = text.indexOf(ch === '<' ? '>' : '＞', i + 1);
      const inner = end < 0 ? '' : text.slice(i + 1, end);
      if (end >= 0 && inner.length <= INLINE_TAG_MAX && !inner.includes('\n')) { i = end + 1; continue; }
    }
    out += ch;
    i++;
  }
  return out.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * 括号里没有字母/数字的整段颜文字或空括号，如 `(´▽`)`、`(｡•́︿•̀｡)`、`()`、`「」`。
 * 这些段送进音素前端会变成空音素段，服务端拿空段调 `torch.cat()` 会整句失败。
 */
const SYMBOL_BRACKETS = /[（(\[［｛{<＜「『][^（）()\[\]［］｛｝{}<>＜＞「」『』\p{L}\p{N}\n]*[）)\]］｝}＞>」』]/gu;

/** 有音素可念的字符：字母、数字（含汉字）。 */
const HAS_SOUND = /[\p{L}\p{N}]/u;

/** 反复去掉，处理嵌套括号；层数有限，不会死循环。 */
function stripSymbolBrackets(text: string): string {
  let out = text;
  for (let i = 0; i < 4; i++) {
    const next = out.replace(SYMBOL_BRACKETS, ' ');
    if (next === out) break;
    out = next;
  }
  return out;
}

/** 只去颜文字/空括号，保留其余标点；合成失败后的中间重试档。 */
export function ttsNoKaomoji(text: string): string {
  return stripSymbolBrackets(text).replace(/\s+/g, ' ').trim();
}

/**
 * 再去掉「符号」类字符(♡ ★ ♪、emoji、装饰符等)与不可见字符。
 *
 * GPT-SoVITS 的音素前端会把这些字符丢掉;当一句话里有一段只剩符号时，
 * 服务端会拿空音素段去调 `torch.cat()` 并抛
 * `torch.cat(): expected a non-empty list of Tensors`，整句合成直接失败。
 * 先把整段颜文字/空括号去掉，再清符号；清完连一个字母/数字都不剩时返回空串，
 * 交给调用方走「Nothing to say」分支，避免把空音素段送进服务端。
 */
export function ttsSafe(text: string): string {
  const cleaned = ttsNoKaomoji(text)
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return HAS_SOUND.test(cleaned) ? cleaned : '';
}

/** 兜底用：连标点一起去掉，只留字母、数字与空白。合成仍失败时拿它重试一次。 */
export function ttsPlain(text: string): string {
  return text.replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
}

/** 粤语口语独有的字/词：用来把粤语行从普通话里分出来，宁可漏判也不误判普通话。 */
const CANTONESE = /[唔咗嘅冇佢哋喺嚟睇嗰乜嘢畀搵瞓攰攞噉咁咩㗎嘥冧氹掟揸喐]|唔该|唔該|点解|點解|边度|邊度|点样|點樣|钟意|鍾意|而家|屋企|咁样|咁樣|嗰阵|嗰陣|呢个|呢個|边个|邊個|呢度|几钱|幾錢|几多|幾多/;

/** 是不是粤语口语写法（汉字与普通话共用，只看独有字词，不交给上游猜）。 */
export function isCantonese(text: string): boolean {
  return CANTONESE.test(text);
}

/**
 * 参考音频台本的语言。api_v2 的 `auto` 用 fast_langdetect 逐段识别，短句（如「主人，」）
 * 常被认成日语，参考端的音素就跟着变成日语；这里按字符集直接判断，避免这个误判。
 */
const SPEECH_LANG_NAME: Record<Exclude<SpeechLang, 'auto' | 'zh'>, string> = {
  en: 'English', ja: 'Japanese', ko: 'Korean', yue: 'Cantonese',
  de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', ru: 'Russian', pt: 'Portuguese',
};

/**
 * `sovits_speak` 的回执开头。模型看不到自己念了什么的时候，气泡和语音对不上它也不会察觉；
 * 这里把真正送进合成器的文字原样带回去（翻译模式下是译文），下一句才有对齐的依据。
 */
export function spokenReceipt(spoken: string, opts: { ahead: number; lang: SpeechLang; translated: boolean }): string {
  const head = opts.ahead > 0 ? `Queued after ${opts.ahead} line(s).` : 'Speaking.';
  const how = opts.translated && opts.lang !== 'auto' && opts.lang !== 'zh'
    ? ` (${SPEECH_LANG_NAME[opts.lang]} translation of the bubble)`
    : '';
  return `${head} Said${how}: "${spoken}"`;
}

export function promptLanguageOf(text: string): Exclude<SpeechLang, 'auto'> {
  if (/[\u3041-\u3096\u3099\u309a\u30a1-\u30fa\u30fc]/.test(text)) return 'ja';
  if (/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(text)) return 'ko';
  if (isCantonese(text)) return 'yue';
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(text)) return 'zh';
  return /[a-z]/i.test(text) ? 'en' : 'zh';
}

/** 假名（平假名/片假名）、谚文、汉字的字符集判定；`synthLangFor` 与 `promptLanguageOf` 共用。 */
const KANA = /[\u3041-\u3096\u3099\u309a\u30a1-\u30fa\u30fc]/;
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/**
 * `auto` 档真正发给合成器的语言。上游的 `auto` 用 fast_langdetect 逐段猜，
 * 中日共用汉字，「主人，」「五十块」这类片段常被判成日语；所以默认仍按整行的字符集定一个语言：
 * 假名 → 日语，韩文 → 韩语，有汉字（无假名/韩文）→ 中文，纯拉丁 → 英文，判断不了才交回 `auto`。
 *
 * 只有明确混排时才原样返回 `auto`，交给上游按语言连续段切分、逐段音素化后一次合成：
 * 假名与汉字同时出现（中日混排），或谚文与汉字/假名同时出现。
 *
 * 中英混排仍然安全：`zh` 档下运行时会保留英文段按英文读，其余按中文。
 * 代价是纯汉字写成的日语（如「五十」）会被当中文——桌宠以中文为主，这个取舍更划算。
 * 显式选了 zh / en / ja / yue / ko 或 SoftVoice 的 de/fr/es/it/ru/pt 的照旧，不受影响。
 */
export function synthLangFor(text: string, setting: SpeechLang): SpeechLang {
  if (setting !== 'auto') return setting;
  const kana = KANA.test(text);
  const hangul = HANGUL.test(text);
  const han = HAN.test(text);
  if ((kana && han) || (hangul && (han || kana))) return 'auto';
  if (kana) return 'ja';
  if (hangul) return 'ko';
  if (isCantonese(text)) return 'yue';
  if (han) return 'zh';
  return /[a-z]/i.test(text) ? 'en' : 'auto';
}
