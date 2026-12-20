import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => state.userData },
}));

import { loadConfiguredSettings, loadSettings, saveSettings } from '../src/main/settings';
import { appSettingsSchema } from '../src/shared/contracts';

describe('settings migration', () => {
  beforeEach(async () => {
    state.userData = await mkdtemp(path.join(tmpdir(), 'ttcut-settings-'));
  });

  afterEach(async () => {
    await rm(state.userData, { recursive: true, force: true });
  });

  it('defaults old settings to automatic calibration and drops the legacy export strategy', async () => {
    await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({
      language: 'en', export_strategy: 'compatible', pre_roll_seconds: 5, post_roll_seconds: 0.5,
    }), 'utf8');
    await expect(loadSettings()).resolves.toEqual({
      language: 'en', calibration_method: 'automatic',
      pre_roll_seconds: 5, post_roll_seconds: 0.5,
      normalize_variable_frame_rate: false,
      scoreboard_style: 'classic',
      analysis_mode: 'standard',
    });
  });

  it('defaults missing timing values to medium before-rally and medium after-rally padding', async () => {
    await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({
      language: 'zh-CN', calibration_method: 'automatic',
    }), 'utf8');
    await expect(loadSettings()).resolves.toMatchObject({
      pre_roll_seconds: 2.5,
      post_roll_seconds: 2,
      normalize_variable_frame_rate: false,
    });
  });

  it('saves settings without an export strategy atomically', async () => {
    const settings = {
      language: 'zh-CN' as const, calibration_method: 'automatic' as const,
      pre_roll_seconds: 2.5 as const, post_roll_seconds: 2 as const,
      normalize_variable_frame_rate: true, analysis_mode: 'fast' as const,
    };
    await expect(saveSettings(settings)).resolves.toEqual(settings);
    expect(JSON.parse(await readFile(path.join(state.userData, 'settings.json'), 'utf8'))).toEqual(settings);
  });

  it('persists Mac acceleration choices without interpreting strings as enabled', async () => {
    const settings = { ...await loadSettings(), mac_hardware_decode: false, mac_hardware_encode: true };
    await saveSettings(settings);
    await expect(loadSettings()).resolves.toEqual(settings);
    await expect(saveSettings({ ...settings, mac_hardware_decode: 'false' })).rejects.toThrow();
  });

  it('drops persisted model selection while preserving the remaining settings', async () => {
    await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({
      language: 'zh-CN', calibration_method: 'automatic', ball_model_profile: 'blurball_v1',
      pre_roll_seconds: 2.5, post_roll_seconds: 2,
    }), 'utf8');
    await expect(loadSettings()).resolves.toEqual({
      language: 'zh-CN', calibration_method: 'automatic', pre_roll_seconds: 2.5, post_roll_seconds: 2,
      normalize_variable_frame_rate: false,
      scoreboard_style: 'classic',
      analysis_mode: 'standard',
    });
    expect(JSON.parse(await readFile(path.join(state.userData, 'settings.json'), 'utf8'))).not.toHaveProperty('ball_model_profile');
  });

  it('drops obsolete analysis choices and thresholds on save', async () => {
    await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({
      language: 'zh-CN', calibration_method: 'automatic', pre_roll_seconds: 2.5, post_roll_seconds: 2,
      analysis_mode: 'two_stage', blurball_confidence_threshold: 0.4,
    }), 'utf8');
    const settings = await loadSettings();
    // The retired BlurBall `two_stage` value never becomes a processing mode.
    expect(settings.analysis_mode).toBe('standard');
    await saveSettings(settings);
    const persisted = JSON.parse(await readFile(path.join(state.userData, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect(persisted.analysis_mode).toBe('standard');
    expect(persisted.normalize_variable_frame_rate).toBe(false);
    expect(persisted).not.toHaveProperty('blurball_confidence_threshold');
  });

  it('ignores invalid legacy recognition settings', async () => {
    await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({
      language: 'zh-CN', calibration_method: 'automatic', pre_roll_seconds: 2.5, post_roll_seconds: 1,
      analysis_mode: 'two_stage', rally_recognition_method: 'unknown',
    }), 'utf8');
    expect(await loadSettings()).not.toHaveProperty('rally_recognition_method');
  });

  it('defaults the processing mode to standard and persists fast', async () => {
    await expect(loadSettings()).resolves.toMatchObject({ analysis_mode: 'standard' });
    await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({ language: 'en' }), 'utf8');
    await expect(loadSettings()).resolves.toMatchObject({ analysis_mode: 'standard' });
    const saved = await saveSettings({ ...await loadSettings(), analysis_mode: 'fast' });
    expect(saved.analysis_mode).toBe('fast');
    await expect(loadSettings()).resolves.toMatchObject({ analysis_mode: 'fast' });
    for (const value of ['full', 'two_stage', 'FAST', 1]) {
      await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({ analysis_mode: value }), 'utf8');
      await expect(loadSettings()).resolves.toMatchObject({ analysis_mode: 'standard' });
    }
    await expect(saveSettings({ ...saved, analysis_mode: 'two_stage' })).rejects.toThrow();
  });

  it('does not expose recognition choices in the new settings schema', async () => {
    const settings = await loadSettings();
    expect(settings).not.toHaveProperty('rally_recognition_method');
    expect(appSettingsSchema.safeParse({ ...settings, rally_recognition_method: 'bounce_events' }).success).toBe(false);
  });

  it('ignores an existing bounce-events selection', async () => {
    await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({
      rally_recognition_method: 'bounce_events',
    }), 'utf8');
    const settings = await loadSettings();
    expect(settings).not.toHaveProperty('rally_recognition_method');
    await saveSettings(settings);
    expect(JSON.parse(await readFile(path.join(state.userData, 'settings.json'), 'utf8'))).not.toHaveProperty('rally_recognition_method');
  });

  it('persists the selected scoreboard style and falls back for an unknown stored style', async () => {
    for (const style of ['classic', 'classic-orange', 'classic-green', 'red-blue'] as const) {
      await saveSettings({ ...await loadSettings(), scoreboard_style: style });
      expect((await loadSettings()).scoreboard_style).toBe(style);
    }
    const settings = await loadSettings();
    expect(appSettingsSchema.safeParse({ ...settings, scoreboard_style: 'unknown' }).success).toBe(false);
    await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({ ...settings, scoreboard_style: 'unknown' }));
    expect((await loadSettings()).scoreboard_style).toBe('classic');
  });

  it('separates configured settings from product defaults', async () => {
    await expect(loadConfiguredSettings()).resolves.toEqual({});
    await writeFile(path.join(state.userData, 'settings.json'), JSON.stringify({
      language: 'en', analysis_mode: 'fast', pre_roll_seconds: 5, post_roll_seconds: 3, scoreboard_style: 'unknown',
    }), 'utf8');
    await expect(loadConfiguredSettings()).resolves.toEqual({ language: 'en', analysis_mode: 'fast', pre_roll_seconds: 5 });
    await writeFile(path.join(state.userData, 'settings.json'), '[]', 'utf8');
    await expect(loadConfiguredSettings()).resolves.toEqual({});
  });
});
