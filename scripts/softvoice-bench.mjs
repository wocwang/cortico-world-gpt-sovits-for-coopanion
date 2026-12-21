/**
 * SoftVoice P2 A/B 基准：同一台机器、同一套运行时/音色，对比 baseline（pad=0/FA=false/无缓存）
 * 与 fast（pad=8/FA=true/8 MiB 缓存）的 firstMs 与 onsetMs。
 *
 *   pnpm bench:softvoice -- --runtime "D:\CoopanionVoice\runtime" [--voice-pack <包目录>] [--count 12]
 *
 * 注意：会启动 SoftVoice worker 占用 Vulkan 显卡；请先停止宿主里的 SoftVoice 或空闲时运行。
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { SoftvoiceServer } from '../src/softvoice.ts';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] ?? fallback : fallback;
};
const runtime = arg('--runtime', process.env.SOFTVOICE_RUNTIME || '').trim();
if (!runtime || !existsSync(runtime)) {
  console.error('用法: pnpm bench:softvoice -- --runtime <SoftVoice 完整运行时目录> [--voice-pack <音色包目录>] [--count 12]');
  process.exit(2);
}
const voicePack = arg('--voice-pack').trim() || null;
const count = Math.max(1, Number(arg('--count', '12')) || 12);
// 每条都不同，避免 fast 的整句缓存影响 A/B；第 count 条之后会单独验证一次缓存命中。
const sentences = Array.from({ length: count }, (_, i) => `第${i + 1}句用于测试轻核语音起音速度，请自然朗读。`);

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
  for await (const c of server.synthesize(text, 'zh')) {
    if (firstMs === null) firstMs = performance.now() - started;
    chunks.push(c.pcm);
    if (c.cacheHit) chunks.cacheHit = true;
  }
  return { pcm: Buffer.concat(chunks), firstMs, cacheHit: chunks.cacheHit === true };
}

async function run(label, spec) {
  const server = new SoftvoiceServer(log);
  await server.start({ ...spec, dir: runtime, voicePackDir: voicePack });
  try {
    const health = server.snapshot().health;
    // 预热一次（worker 启动也预热过；这里确保 HTTP 通道与首句都热起来，且不计入统计）。
    await collect(server, '预热一句。');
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
      label,
      samples: first.length,
      firstMsMedian: median(first),
      onsetMsMedian: median(onset),
      cache: hit,
      health: health ? {
        frames: health.voice?.frames,
        refPadFrames: health.fast?.refPadFrames,
        flashAttention: health.fast?.flashAttention,
        cache: health.cache,
        gate: health.gate,
      } : null,
    };
  } finally {
    await server.stop();
  }
}

const baseline = await run('baseline', {
  refPadFrames: 0, flashAttention: false, cache: false, gateMode: 'fast', headTrimMs: 8,
});
const fast = await run('fast', {
  refPadFrames: 8, flashAttention: true, cache: true, gateMode: 'fast', headTrimMs: 8,
});
console.log(JSON.stringify({ runtime, voicePack, count, baseline, fast }, null, 2));
