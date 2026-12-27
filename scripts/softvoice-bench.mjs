/**
 * SoftVoice P3 A/B 基准：同一台机器、同一套运行时/音色，对比 baseline（pad=0/FA=false/无缓存）
 * 与 fast（pad=8/FA=true/8 MiB 缓存）的 firstMs 与 onsetMs。
 *
 *   pnpm bench:softvoice -- --runtime "D:\CoopanionVoice\runtime" [--voice-pack <包目录>]
 *     [--lang zh|en|ja|ko|de|fr|es|it|ru|pt] [--count 12] [--rounds 1]
 *
 * 口径与 softvoice-stream 对齐：firstMs = 首块到达；onsetMs = 首块到达 + 输出 PCM 首个
 * |s16| > 327（约 1% 满幅）的偏移；缓存命中单独统计、不计入中位数。
 * --rounds 2 时第二轮按 fast → baseline 倒序执行，抵消顺序偏差。
 * 注意：会启动 SoftVoice worker 占用 Vulkan 显卡；请先停止宿主里的 SoftVoice 或空闲时运行。
 */
import { existsSync } from 'node:fs';
import { SoftvoiceServer } from '../src/softvoice.ts';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] ?? fallback : fallback;
};
const runtime = arg('--runtime', process.env.SOFTVOICE_RUNTIME || '').trim();
if (!runtime || !existsSync(runtime)) {
  console.error('用法: pnpm bench:softvoice -- --runtime <SoftVoice 完整运行时目录> [--voice-pack <音色包目录>] [--lang zh|en|ja|ko|de|fr|es|it|ru|pt] [--count 12] [--rounds 1]');
  process.exit(2);
}
const voicePack = arg('--voice-pack').trim() || null;
const langArg = arg('--lang', 'zh').trim().toLowerCase();
const BENCH_LANGS = ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'it', 'ru', 'pt'];
const lang = BENCH_LANGS.includes(langArg) ? langArg : 'zh';
const count = Math.max(1, Number(arg('--count', '12')) || 12);
const rounds = Math.max(1, Math.min(4, Number(arg('--rounds', '1')) || 1));

// 每条都不同，避免 fast 的整句缓存影响 A/B；最后单独验证一次缓存命中。
const lines = {
  zh: Array.from({ length: count }, (_, i) => `第${i + 1}句用于测试轻核语音起音速度，请自然朗读。`),
  en: Array.from({ length: count }, (_, i) => `Line ${i + 1} checks how quickly the local voice starts speaking in English.`),
  ja: Array.from({ length: count }, (_, i) => `これは起音の速さを確かめるための${i + 1}番目の短い文です。`),
  ko: Array.from({ length: count }, (_, i) => `${i + 1}번째 문장입니다. 현지 목소리의 시작 속도를 확인해 봅니다.`),
  de: Array.from({ length: count }, (_, i) => `Satz ${i + 1} prüft, wie schnell die lokale Stimme auf Deutsch beginnt.`),
  fr: Array.from({ length: count }, (_, i) => `Phrase ${i + 1} vérifie la vitesse de démarrage de la voix locale en français.`),
  es: Array.from({ length: count }, (_, i) => `La frase ${i + 1} comprueba la rapidez con la que la voz local empieza en español.`),
  it: Array.from({ length: count }, (_, i) => `La frase ${i + 1} verifica quanto rapidamente inizia la voce locale in italiano.`),
  ru: Array.from({ length: count }, (_, i) => `Фраза ${i + 1} проверяет, как быстро локальный голос начинает говорить по-русски.`),
  pt: Array.from({ length: count }, (_, i) => `A frase ${i + 1} verifica a rapidez com que a voz local começa em português.`),
};
const sentences = lines[lang];

const log = { info: () => {}, warn: (...a) => console.error(...a) };
const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const onsetOffsetMs = (pcm) => {
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > 327) return (i / 2 / 24_000) * 1000;
  }
  return null;
};

async function collect(server, text) {
  const chunks = [];
  let firstMs = null;
  const started = performance.now();
  for await (const c of server.synthesize(text, lang)) {
    if (firstMs === null) firstMs = performance.now() - started;
    chunks.push(c.pcm);
    if (c.cacheHit) chunks.cacheHit = true;
  }
  return { pcm: Buffer.concat(chunks), firstMs, cacheHit: chunks.cacheHit === true };
}

async function runOnce(spec) {
  const server = new SoftvoiceServer(log);
  await server.start({ ...spec, dir: runtime, voicePackDir: voicePack });
  try {
    const health = server.snapshot().health;
    // 预热一次（worker 启动也预热过；这里确保 HTTP 通道与首句都热起来，且不计入统计）。
    await collect(server, lang === 'zh' ? '预热一句。' : lang === 'ja' ? '準備です。' : 'Warming up.');
    const first = [];
    const onset = [];
    for (const text of sentences) {
      const r = await collect(server, text);
      if (r.firstMs === null) continue;
      first.push(r.firstMs);
      const off = onsetOffsetMs(r.pcm);
      if (off !== null) onset.push(r.firstMs + off);
    }
    let hit = null;
    if (spec.cache) {
      const r = await collect(server, sentences[0]);
      hit = { cacheHit: r.cacheHit, firstMs: r.firstMs };
    }
    return {
      first,
      onset,
      cache: hit,
      health: health ? {
        frames: health.voice?.frames,
        refPadFrames: health.fast?.refPadFrames,
        flashAttention: health.fast?.flashAttention,
        cache: health.cache,
        gate: health.gate,
        language: health.language,
      } : null,
    };
  } finally {
    await server.stop();
  }
}

const specs = {
  baseline: { refPadFrames: 0, flashAttention: false, cache: false, gateMode: 'fast', headTrimMs: 8 },
  fast: { refPadFrames: 8, flashAttention: true, cache: true, gateMode: 'fast', headTrimMs: 8 },
};
const acc = {
  baseline: { first: [], onset: [], cache: null, health: null },
  fast: { first: [], onset: [], cache: null, health: null },
};
for (let round = 0; round < rounds; round++) {
  const order = round % 2 === 0 ? ['baseline', 'fast'] : ['fast', 'baseline'];
  for (const label of order) {
    const r = await runOnce(specs[label]);
    acc[label].first.push(...r.first);
    acc[label].onset.push(...r.onset);
    if (r.cache) acc[label].cache = r.cache;
    if (r.health) acc[label].health = r.health;
  }
}
const summary = (label) => ({
  label,
  samples: acc[label].first.length,
  firstMsMedian: median(acc[label].first),
  onsetMsMedian: median(acc[label].onset),
  cache: acc[label].cache,
  health: acc[label].health,
});
console.log(JSON.stringify({
  runtime, voicePack, lang, count, rounds,
  baseline: summary('baseline'),
  fast: summary('fast'),
}, null, 2));
