// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { CliError } from '../src/shared/cli-protocol';
import { createCliCommandHandlers, redactPaths, type CliCommandDependencies } from '../src/main/cli/commands';
import type { AppSettings, ComponentStatus } from '../src/shared/contracts';

const defaults: AppSettings = {
  language: 'zh-CN', calibration_method: 'automatic', pre_roll_seconds: 2.5, post_roll_seconds: 1,
  normalize_variable_frame_rate: false, scoreboard_style: 'classic', analysis_mode: 'standard',
};

const components = (analysis: boolean): ComponentStatus => ({
  analysis: { available: analysis, version: '1', path: '/private/analysis', acceleration: analysis ? 'directml' : 'unavailable', detail: analysis ? null : "ENOENT: no such file or directory, access '/Users/someone/TTcut/.runtime/bin/TTcutWorker'" },
  media: { available: true, version: '7', path: '/private/ffmpeg', active_encoder: 'libopenh264', x264_available: false, detail: null },
});

function handlers(overrides: Partial<CliCommandDependencies> = {}) {
  return createCliCommandHandlers({
    appVersion: '1.3.12', productName: 'TTcut', platform: 'win32', arch: 'x64',
    loadSettings: async () => ({ ...defaults, analysis_mode: 'fast' }),
    loadConfiguredSettings: async () => ({ analysis_mode: 'fast' }),
    defaultSettings: defaults,
    inspectComponents: async () => components(true),
    platformCompatibility: async () => ({ status: 'supported', reason: 'supported', platform: 'win32', architecture: 'x64', build_number: null, installation_type: 'Unknown' }),
    ...overrides,
  });
}

describe('CLI commands', () => {
  it('lists implemented commands and never reports planned features as available', async () => {
    const result = await handlers().capabilities!({}) as { commands: string[]; features: Record<string, { status: string }> };
    expect(result.commands).toEqual(['version', 'capabilities', 'doctor', 'settings.show', 'settings.resolve',
      'jobs.plan', 'jobs.submit', 'jobs.list', 'jobs.status', 'jobs.cancel', 'jobs.retry',
      'analyses.list', 'rallies.list', 'exports.check', 'exports.render', 'drafts.show', 'drafts.save',
      'frames.calibration', 'calibration.check', 'jobs.calibrate', 'rallies.inspect', 'evidence.clear',
      'matches.create', 'matches.list', 'matches.show', 'matches.update', 'matches.review', 'matches.plan', 'matches.export', 'matches.evaluate',
      'phone.devices', 'phone.scan', 'phone.covers', 'phone.import', 'phone.status', 'phone.retry', 'phone.cancel', 'phone.send']);
    expect(result.features.analysis?.status).toBe('available');
    expect(result.features.jobs?.status).toBe('available');
    expect(result.features.custom_scoreboards?.status).toBe('not_implemented');
    // Phones over USB on Windows and macOS only.
    expect(result.features.phone_transfer_jobs).toEqual({ status: 'available', scope: 'cli' });
    const linux = await handlers({ platform: 'linux' }).capabilities!({}) as { features: Record<string, unknown> };
    expect(linux.features.phone_transfer_jobs).toEqual({ status: 'unavailable', reason: 'unsupported_platform', scope: 'cli' });
    expect(result.features.player_scoring?.status).toBe('available');
  });

  it('reports jobs as unavailable when analysis or media is missing', async () => {
    type Features = { features: Record<string, { status: string; reason?: string; scope: string }> };
    const noAnalysis = await handlers({ inspectComponents: async () => components(false) }).capabilities!({}) as Features;
    expect(noAnalysis.features.jobs).toEqual({ status: 'unavailable', reason: 'analysis_component_missing', scope: 'cli' });
    const noMedia = await handlers({ inspectComponents: async () => ({ ...components(true), media: { ...components(true).media, available: false } }) }).capabilities!({}) as Features;
    expect(noMedia.features.jobs).toEqual({ status: 'unavailable', reason: 'media_component_missing', scope: 'cli' });
  });

  it('tells desktop-only features apart from what an agent can call', async () => {
    const result = await handlers().capabilities!({}) as { features: Record<string, { scope: string }> };
    expect(Object.fromEntries(Object.entries(result.features).map(([name, feature]) => [name, feature.scope]))).toEqual({
      settings_resolve: 'cli', jobs: 'cli', rallies: 'cli', export_plans: 'cli', drafts: 'cli', calibration: 'cli', rally_evidence: 'cli', player_scoring: 'cli', scoreboard_export: 'cli', analysis: 'desktop', export: 'desktop', android_transfer: 'desktop',
      phone_transfer_jobs: 'cli', custom_scoreboards: 'cli',
    });
  });

  it('reports missing components in doctor without exposing install paths', async () => {
    const result = await handlers({ inspectComponents: async () => components(false) }).doctor!({});
    expect(result).toMatchObject({ healthy: false, checks: expect.arrayContaining([{ id: 'analysis', status: 'fail', detail: "ENOENT: no such file or directory, access '<path>'" }]) });
    expect(JSON.stringify(result)).not.toContain('/private/');
    expect(JSON.stringify(result)).not.toContain('someone');
  });

  it('redacts Windows and POSIX paths but keeps the reason', () => {
    expect(redactPaths('Missing C:\\Users\\Someone\\AppData\\Local\\TTcut\\worker.exe (code 2)')).toBe('Missing <path> (code 2)');
    expect(redactPaths('spawn /Users/someone/Library/TTcut/bin/ffmpeg ENOENT')).toBe('spawn <path> ENOENT');
    expect(redactPaths('worker/v1.2 timed out')).toBe('worker/v1.2 timed out');
    expect(redactPaths("access 'C:\\Program Files\\TTcut\\w.exe' failed")).toBe("access '<path>' failed");
    expect(redactPaths('open "/Users/a/Library/Application Support/TTcut/x"')).toBe('open "<path>"');
    expect(redactPaths(null)).toBeNull();
  });

  it('shows which settings the user configured', async () => {
    await expect(handlers()['settings.show']!({})).resolves.toMatchObject({
      settings: { analysis_mode: 'fast' }, configured_keys: ['analysis_mode'], product_defaults: { highlight: { bounce_threshold: 5 } },
    });
  });

  it('resolves job settings from the configured values and turns conflicts into CLI errors', async () => {
    await expect(handlers()['settings.resolve']!({ highlight: { kind: 'bounces', op: 'gt', value: 8 } })).resolves.toMatchObject({
      effective_settings: { analysis_mode: 'standard' }, overrides: [{ reason: 'bounces_required' }], persisted: false,
    });
    const conflict = await Promise.resolve(handlers()['settings.resolve']!({ analysis_mode: 'fast', highlight: { kind: 'bounces', op: 'gt', value: 8 } }))
      .catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(CliError);
    expect(conflict).toMatchObject({ code: 'conflict', details: { reason: 'fast_mode_without_bounces' } });
  });
});
