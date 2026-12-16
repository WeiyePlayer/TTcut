// @vitest-environment node
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isTtcutOutputName, resolveJobInputs } from '../src/main/cli/job-inputs';

describe('CLI job inputs', () => {
  let root = '';
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'ttcut-inputs-'));
    await mkdir(path.join(root, 'day', 'later'), { recursive: true });
    await mkdir(path.join(root, 'day', 'match_TTcut_自定义'), { recursive: true });
    for (const name of ['day/clip10.mp4', 'day/clip2.MOV', 'day/notes.txt', 'day/.hidden.mp4', 'day/clip2_TTcut_所有回合.mp4',
      'day/later/clip1.mp4', 'day/match_TTcut_自定义/001_回合001.mp4', 'single.mp4']) {
      await writeFile(path.join(root, name), 'video');
    }
    await writeFile(path.join(root, 'empty.mp4'), '');
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('recognises TTcut outputs and hidden files', () => {
    expect(isTtcutOutputName('match_TTcut_精彩回合_5板.mp4')).toBe(true);
    expect(isTtcutOutputName('match_TTcut_所有回合_2.mp4')).toBe(true);
    expect(isTtcutOutputName('.match.1234.partial.mp4')).toBe(true);
    expect(isTtcutOutputName('match.mp4')).toBe(false);
  });

  it('keeps the given order, sorts folders naturally and skips outputs, other files and subfolders', async () => {
    const { files, rejected } = await resolveJobInputs([path.join(root, 'single.mp4'), path.join(root, 'day')], false);
    expect(files.map((file) => file.name)).toEqual(['single.mp4', 'clip2.MOV', 'clip10.mp4']);
    expect(files[0]).toMatchObject({ size: 5, modified_ms: expect.any(Number) });
    expect(rejected).toEqual([{ input: path.join(root, 'day', 'clip2_TTcut_所有回合.mp4'), reason: 'ttcut_output' }]);
  });

  it('reads subfolders only when recursive, never TTcut export folders', async () => {
    const { files } = await resolveJobInputs([path.join(root, 'day')], true);
    expect(files.map((file) => file.name)).toEqual(['clip2.MOV', 'clip10.mp4', 'clip1.mp4']);
  });

  it('reports each unusable input with a reason and drops duplicates, including links', async () => {
    await symlink(path.join(root, 'single.mp4'), path.join(root, 'link.mp4'));
    const { files, rejected } = await resolveJobInputs([
      path.join(root, 'single.mp4'), path.join(root, 'link.mp4'), path.join(root, 'missing.mp4'),
      path.join(root, 'day', 'notes.txt'), path.join(root, 'empty.mp4'), 'relative/video.mp4', path.join(root, 'day', 'later', '..', 'later'),
    ], false);
    expect(files.map((file) => file.name)).toEqual(['single.mp4', 'clip1.mp4']);
    expect(rejected.map((entry) => entry.reason)).toEqual(['duplicate', 'not_found', 'unsupported_type', 'empty_file', 'not_absolute']);
  });

  it('reports an empty folder', async () => {
    await mkdir(path.join(root, 'nothing'));
    await expect(resolveJobInputs([path.join(root, 'nothing')], false)).resolves.toEqual({ files: [], rejected: [{ input: path.join(root, 'nothing'), reason: 'empty_directory' }] });
  });
});
