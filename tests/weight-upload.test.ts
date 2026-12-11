import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GPT_SOVITS_DEFAULTS, type GptSovitsConfigSection } from '../src/config.ts';
import type { CustomVoice } from '../src/custom-voice.ts';
import { GptSovitsWorld } from '../src/world.ts';

/** 只测面板的权重上传与清理；不碰推理服务与播放器。 */
function setup(): { world: GptSovitsWorld; cfg: GptSovitsConfigSection } {
  const cfg = structuredClone(GPT_SOVITS_DEFAULTS);
  const world = new GptSovitsWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: mkdtempSync(join(tmpdir(), 'gsv-upload-')),
    botDir: tmpdir(),
    runtimesRoot: () => join(tmpdir(), 'gsv-rt'),
    modelsRoot: () => join(tmpdir(), 'gsv-models'),
    persist: (patch) => { Object.assign(cfg, patch); },
    secret: () => '',
  });
  (world as unknown as { log: unknown }).log = { warn: () => {}, info: () => {} };
  return { world, cfg };
}

const begin = async (w: GptSovitsWorld, name: string): Promise<{ id: string }> =>
  await w.invoke('voices', 'weightUploadBegin', [name]) as { id: string };

const upload = async (w: GptSovitsWorld, name: string, payload: Buffer): Promise<string> => {
  const { id } = await begin(w, name);
  await w.invoke('voices', 'weightUploadChunk', [id, payload.toString('base64')]);
  return (await w.invoke('voices', 'weightUploadEnd', [id]) as { path: string }).path;
};

const voice = (id: string, weights: { gpt: string; sovits: string }): CustomVoice => ({
  id, name: id, audio: '', text: '', weights,
});

describe('自备权重的分片上传', () => {
  it('begin → chunk → end 按原文件名落盘并返回绝对路径', async () => {
    const { world } = setup();
    const payload = Buffer.from('fake-ckpt-bytes');
    const path = await upload(world, '我的权重.ckpt', payload);
    expect(path).toMatch(/我的权重\.ckpt$/);
    expect(readFileSync(path)).toEqual(payload);
  });

  it('同名文件已存在时加 -2 后缀，避免覆盖被引用的文件', async () => {
    const { world } = setup();
    const first = await upload(world, 'demo.ckpt', Buffer.from('a'));
    const second = await upload(world, 'demo.ckpt', Buffer.from('b'));
    expect(first).toMatch(/demo\.ckpt$/);
    expect(second).toMatch(/demo-2\.ckpt$/);
  });

  it('只接受 .ckpt / .pth', async () => {
    const { world } = setup();
    await expect(begin(world, 'demo.wav')).rejects.toThrow(/ckpt|pth/);
  });

  it('abort 删掉已经写入的临时文件', async () => {
    const { world } = setup();
    const { id } = await begin(world, 'demo.pth');
    await world.invoke('voices', 'weightUploadChunk', [id, Buffer.alloc(16, 1).toString('base64')]);
    await world.invoke('voices', 'weightUploadAbort', [id]);
    const dir = join((world as unknown as { opts: { dataDir: string } }).opts.dataDir, 'weights');
    expect(readdirSync(dir).filter((name) => name.endsWith('.pth'))).toEqual([]);
  });

  it('删除音色时清理只被它引用的权重副本', async () => {
    const { world, cfg } = setup();
    const path = await upload(world, 'demo.ckpt', Buffer.from('a'));
    cfg.voices = [voice('cv-1', { gpt: path, sovits: '' })];
    await world.invoke('voices', 'remove', ['cv-1']);
    expect(existsSync(path)).toBe(false);
  });

  it('别的音色或全局权重还在引用时保留副本', async () => {
    const { world, cfg } = setup();
    const path = await upload(world, 'demo.ckpt', Buffer.from('a'));
    cfg.voices = [voice('cv-1', { gpt: path, sovits: '' }), voice('cv-2', { gpt: path, sovits: '' })];
    await world.invoke('voices', 'remove', ['cv-1']);
    expect(existsSync(path)).toBe(true);
    cfg.voices = [voice('cv-2', { gpt: path, sovits: '' })];
    cfg.weights = { gpt: path, sovits: '' };
    await world.invoke('voices', 'remove', ['cv-2']);
    expect(existsSync(path)).toBe(true);
  });
});
