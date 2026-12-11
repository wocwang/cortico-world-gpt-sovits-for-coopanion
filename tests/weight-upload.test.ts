import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS } from '../src/config.ts';
import { GptSovitsWorld } from '../src/world.ts';

/** 只测面板的权重上传三个方法；不碰推理服务与播放器。 */
function world(): GptSovitsWorld {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  const w = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: mkdtempSync(join(tmpdir(), 'gsv-upload-')),
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
    modelsRoot: () => join(tmpdir(), 'gsv-models'),
    persist: (patch) => { Object.assign(cfg, patch); },
    secret: () => '',
  });
  (w as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  return w;
}

const begin = async (w: GptSovitsWorld, name: string): Promise<{ id: string }> =>
  await w.invoke('voices', 'weightUploadBegin', [name]) as { id: string };

describe('自备权重的分片上传', () => {
  it('begin → chunk → end 把字节落盘并返回绝对路径', async () => {
    const w = world();
    const payload = Buffer.from('fake-ckpt-bytes');
    const { id } = await begin(w, 'demo.ckpt');
    await w.invoke('voices', 'weightUploadChunk', [id, payload.toString('base64')]);
    const done = await w.invoke('voices', 'weightUploadEnd', [id]) as { path: string };
    expect(done.path).toMatch(/\.ckpt$/);
    expect(readFileSync(done.path)).toEqual(payload);
  });

  it('只接受 .ckpt / .pth', async () => {
    const w = world();
    await expect(begin(w, 'demo.wav')).rejects.toThrow(/ckpt|pth/);
  });

  it('abort 删掉已经写入的临时文件', async () => {
    const w = world();
    const { id } = await begin(w, 'demo.pth');
    const chunk = Buffer.alloc(16, 1);
    await w.invoke('voices', 'weightUploadChunk', [id, chunk.toString('base64')]);
    await w.invoke('voices', 'weightUploadAbort', [id]);
    const dir = join((w as unknown as { opts: { dataDir: string } }).opts.dataDir, 'weights');
    expect(readdirSync(dir).filter((name) => name.startsWith('wu-'))).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });
});
