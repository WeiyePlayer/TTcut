import { describe, expect, it } from 'vitest';
import { JobSettingsConflict, jobSettingsRequestSchema, resolveJobSettings } from '../src/domain/job-settings';
import type { AppSettings } from '../src/shared/contracts';

const defaults: AppSettings = {
  language: 'zh-CN',
  calibration_method: 'automatic',
  pre_roll_seconds: 2.5,
  post_roll_seconds: 1,
  normalize_variable_frame_rate: false,
  scoreboard_style: 'classic',
  analysis_mode: 'standard',
};

describe('job settings resolution', () => {
  it('takes the request first, then configured settings, then product defaults', () => {
    const resolved = resolveJobSettings(
      { pre_roll_seconds: 5, scoreboard_style: 'red-blue' },
      { post_roll_seconds: 4, scoreboard_style: 'classic-green' },
      defaults,
    );
    expect(resolved.effective_settings).toMatchObject({
      pre_roll_seconds: 5, post_roll_seconds: 4, scoreboard_style: 'classic-green', analysis_mode: 'fast', calibration_method: 'none',
    });
    expect(resolved.sources).toMatchObject({
      pre_roll_seconds: 'settings', post_roll_seconds: 'request', scoreboard_style: 'request', analysis_mode: 'default', calibration_method: 'derived',
    });
    expect(resolved.overrides).toEqual([]);
    expect(resolved.persisted).toBe(false);
  });

  it('runs fast by default and never inherits the desktop analysis mode', () => {
    for (const configured of [{}, { analysis_mode: 'standard' as const }, { analysis_mode: 'fast' as const }]) {
      const resolved = resolveJobSettings(configured, {}, defaults);
      expect(resolved.effective_settings.analysis_mode).toBe('fast');
      expect(resolved.sources.analysis_mode).toBe('default');
      expect(resolved.overrides).toEqual([]);
    }
    const tier = resolveJobSettings({ analysis_mode: 'standard' }, { highlight: { kind: 'duration_tier', tier: 'rally' } }, defaults);
    expect(tier.effective_settings.analysis_mode).toBe('fast');
    const standard = resolveJobSettings({}, { analysis_mode: 'standard' }, defaults);
    expect(standard.effective_settings).toMatchObject({ analysis_mode: 'standard', calibration_method: 'automatic' });
    expect(standard.sources.analysis_mode).toBe('request');
  });

  it('derives standard analysis when calibration is asked for', () => {
    const resolved = resolveJobSettings({}, { calibration_method: 'manual' }, defaults);
    expect(resolved.effective_settings).toMatchObject({ analysis_mode: 'standard', calibration_method: 'manual' });
    expect(resolved.sources.analysis_mode).toBe('derived');
    expect(resolved.overrides).toEqual([{ key: 'analysis_mode', from: 'fast', to: 'standard', reason: 'calibration_requested' }]);
  });

  it('reports the page highlight defaults when no condition is given', () => {
    const resolved = resolveJobSettings({}, {}, defaults);
    expect(resolved.effective_settings.highlight).toEqual({ kind: 'product_default', bounce_threshold: 5, duration_tier: 'rally' });
    expect(resolved.sources.highlight).toBe('default');
  });

  it('switches the default fast mode to standard for this job when bounces are asked for, without touching the settings', () => {
    const configured: Partial<AppSettings> = { analysis_mode: 'fast' };
    const resolved = resolveJobSettings(configured, { highlight: { kind: 'bounces', op: 'gt', value: 8 } }, defaults);
    expect(resolved.effective_settings.analysis_mode).toBe('standard');
    expect(resolved.effective_settings.calibration_method).toBe('automatic');
    expect(resolved.sources.analysis_mode).toBe('derived');
    expect(resolved.overrides).toEqual([{ key: 'analysis_mode', from: 'fast', to: 'standard', reason: 'bounces_required' }]);
    expect(resolved.effective_settings.highlight).toEqual({ kind: 'bounces', op: 'gt', value: 8 });
    expect(configured).toEqual({ analysis_mode: 'fast' });
  });

  it('keeps "more than" and "at least" apart and accepts counts outside the 3/5/7 tiers', () => {
    expect(resolveJobSettings({}, { highlight: { kind: 'bounces', op: 'gt', value: 8 } }, defaults).effective_settings.highlight)
      .toEqual({ kind: 'bounces', op: 'gt', value: 8 });
    expect(resolveJobSettings({}, { highlight: { kind: 'bounces', op: 'gte', value: 8 } }, defaults).effective_settings.highlight)
      .toEqual({ kind: 'bounces', op: 'gte', value: 8 });
  });

  it('refuses an explicit fast mode combined with bounces or calibration instead of guessing', () => {
    expect(() => resolveJobSettings({}, { analysis_mode: 'fast', highlight: { kind: 'bounces', op: 'gte', value: 8 } }, defaults))
      .toThrow(JobSettingsConflict);
    expect(() => resolveJobSettings({}, { analysis_mode: 'fast', calibration_method: 'manual' }, defaults))
      .toThrow(JobSettingsConflict);
  });

  it('switches a saved fast mode to standard when calibration is asked for', () => {
    const resolved = resolveJobSettings({ analysis_mode: 'fast' }, { calibration_method: 'manual' }, defaults);
    expect(resolved.effective_settings).toMatchObject({ analysis_mode: 'standard', calibration_method: 'manual' });
    expect(resolved.overrides[0]?.reason).toBe('calibration_requested');
  });

  it('does not calibrate in fast mode and keeps duration tiers in fast mode', () => {
    const resolved = resolveJobSettings({ analysis_mode: 'fast', calibration_method: 'manual' }, { highlight: { kind: 'duration_tier', tier: 'long_rally' } }, defaults);
    expect(resolved.effective_settings).toMatchObject({ analysis_mode: 'fast', calibration_method: 'none', highlight: { kind: 'duration_tier', tier: 'long_rally' } });
    expect(resolved.sources.calibration_method).toBe('derived');
    expect(resolved.overrides).toEqual([]);
  });

  it('validates requests strictly', () => {
    expect(jobSettingsRequestSchema.safeParse({ pre_roll_seconds: 3 }).success).toBe(false);
    expect(jobSettingsRequestSchema.safeParse({ language: 'en' }).success).toBe(false);
    expect(jobSettingsRequestSchema.safeParse({ highlight: { kind: 'bounces', op: 'gt', value: 7.5 } }).success).toBe(false);
    expect(jobSettingsRequestSchema.safeParse({ highlight: { kind: 'bounces', op: 'gte', value: 12 } }).success).toBe(true);
  });
});
