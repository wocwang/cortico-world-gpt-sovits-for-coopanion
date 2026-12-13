import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { GSV_ASSET, GSV_VERSION } from '../src/catalog.ts';
import { GsvJob } from '../src/gsv-install.ts';

const root = mkdtempSync(join(tmpdir(), 'gsv-job-'));
const exe = process.platform === 'win32' ? 'gsv_server.exe' : 'gsv_server';
const python = process.platform === 'win32' ? 'python.exe' : 'python3';

afterAll(() => rmSync(root, { recursive: true, force: true }));

const write = (path: string): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'x');
};

describe('gsv.cpp 一键包安装任务', () => {
  it('目标目录按版本隔离，未安装时是 absent', () => {
    const job = new GsvJob(() => root);
    expect(job.dir()).toBe(join(root, 'gsv-cpp', GSV_VERSION));
    expect(job.bytes()).toBe(GSV_ASSET.bytes);
    expect(job.status().phase).toBe('absent');
  });

  it('装好（目录探测通过）后状态是 ready', () => {
    const job = new GsvJob(() => root);
    const dir = job.dir();
    write(join(dir, 'runtime', 'gsv', exe));
    for (const name of [
      'gsv-ar-q8.gguf',
      'gsv-cond-f16.gguf',
      'gsv-dit-f16all.gguf',
      'gsv-hubert-f16.gguf',
      'gsv-refcode.gguf',
      'gsv-vocoder-f32.gguf',
      'gsv-bert-f16.gguf',
    ]) write(join(dir, 'runtime', 'models', name));
    write(join(dir, 'runtime', 'python', python));
    write(join(dir, 'runtime', 'frontend', 'text_sidecar.py'));
    expect(job.status().phase).toBe('ready');
  });

  it('包信息钉住字节数、SHA-256 与国内镜像', () => {
    expect(GSV_ASSET.bytes).toBe(3_391_530_739);
    expect(GSV_ASSET.sha256).toHaveLength(64);
    expect(GSV_ASSET.sources[0]).toContain('hf-mirror.com');
    expect(GSV_ASSET.sources.some((url) => url.includes('huggingface.co'))).toBe(true);
  });
});
