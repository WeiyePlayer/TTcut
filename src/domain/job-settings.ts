import { z } from 'zod';
import {
  ANALYSIS_MODE_VALUES,
  DURATION_HIGHLIGHT_TIER_VALUES,
  POST_ROLL_VALUES,
  PRE_ROLL_VALUES,
  scoreboardStyleSchema,
  type AppSettings,
  type DurationHighlightTier,
} from '../shared/contracts';

/**
 * Highlight defaults the desktop pages start from. They are page state today,
 * not saved settings, so the CLI reports them as product defaults.
 */
export const HIGHLIGHT_PRODUCT_DEFAULT = {
  bounce_threshold: 5,
  duration_tier: 'rally' as DurationHighlightTier,
} as const;

const highlightRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('default') }).strict(),
  // "超过 8 板" is gt, "至少 8 板" is gte. Any count is allowed: it becomes a per-rally query, never the nearest tier.
  z.object({ kind: z.literal('bounces'), op: z.enum(['gt', 'gte']), value: z.number().int().min(0).max(999) }).strict(),
  z.object({ kind: z.literal('duration_tier'), tier: z.enum(DURATION_HIGHLIGHT_TIER_VALUES) }).strict(),
]);

/** What the user said for this job only. Anything left out is inherited. */
export const jobSettingsRequestSchema = z.object({
  analysis_mode: z.enum(ANALYSIS_MODE_VALUES).optional(),
  calibration_method: z.enum(['manual', 'automatic']).optional(),
  pre_roll_seconds: z.union(PRE_ROLL_VALUES.map((value) => z.literal(value))).optional(),
  post_roll_seconds: z.union(POST_ROLL_VALUES.map((value) => z.literal(value))).optional(),
  normalize_variable_frame_rate: z.boolean().optional(),
  scoreboard_style: scoreboardStyleSchema.optional(),
  highlight: highlightRequestSchema.optional(),
}).strict();
export type JobSettingsRequest = z.infer<typeof jobSettingsRequestSchema>;

export type SettingSource = 'request' | 'settings' | 'default' | 'derived';

export type EffectiveHighlight =
  | { kind: 'product_default'; bounce_threshold: number; duration_tier: DurationHighlightTier }
  | { kind: 'bounces'; op: 'gt' | 'gte'; value: number }
  | { kind: 'duration_tier'; tier: DurationHighlightTier };

export type EffectiveJobSettings = {
  analysis_mode: AppSettings['analysis_mode'];
  /** Fast analysis never calibrates. */
  calibration_method: AppSettings['calibration_method'] | 'none';
  pre_roll_seconds: AppSettings['pre_roll_seconds'];
  post_roll_seconds: AppSettings['post_roll_seconds'];
  normalize_variable_frame_rate: boolean;
  /** The look used when a scoreboard is asked for; choosing a style never turns one on. */
  scoreboard_style: NonNullable<AppSettings['scoreboard_style']>;
  highlight: EffectiveHighlight;
};

export type SettingOverride = {
  key: keyof EffectiveJobSettings;
  from: unknown;
  to: unknown;
  reason: 'bounces_required' | 'calibration_requested';
};

export type ResolvedJobSettings = {
  effective_settings: EffectiveJobSettings;
  sources: Record<keyof EffectiveJobSettings, SettingSource>;
  overrides: SettingOverride[];
  /** Saved preferences are never changed by a job. */
  persisted: false;
};

export class JobSettingsConflict extends Error {
  constructor(readonly reason: 'fast_mode_without_bounces' | 'fast_mode_without_calibration', message: string) {
    super(message);
    this.name = 'JobSettingsConflict';
  }
}

/** CLI jobs analyze in fast mode unless they need bounces or calibration. */
export const CLI_DEFAULT_ANALYSIS_MODE: AppSettings['analysis_mode'] = 'fast';

/**
 * Resolves the settings one job runs with: this request first, then what the
 * user configured in settings, then product defaults. Nothing is saved. The
 * analysis mode is the exception: request, else fast.
 */
export function resolveJobSettings(configured: Partial<AppSettings>, request: JobSettingsRequest, productDefaults: AppSettings): ResolvedJobSettings {
  const overrides: SettingOverride[] = [];
  const pick = <K extends keyof AppSettings>(key: K): { value: NonNullable<AppSettings[K]>; source: SettingSource } => {
    const requested = (request as Partial<AppSettings>)[key];
    if (requested !== undefined) return { value: requested as NonNullable<AppSettings[K]>, source: 'request' };
    if (configured[key] !== undefined) return { value: configured[key] as NonNullable<AppSettings[K]>, source: 'settings' };
    return { value: productDefaults[key] as NonNullable<AppSettings[K]>, source: 'default' };
  };

  // The CLI's analysis mode comes from this request alone (fast by default); the desktop's
  // configured mode never leaks into agent jobs. Other settings still fall back to the desktop.
  const mode: { value: AppSettings['analysis_mode']; source: SettingSource } = request.analysis_mode !== undefined
    ? { value: request.analysis_mode, source: 'request' }
    : { value: CLI_DEFAULT_ANALYSIS_MODE, source: 'default' };
  const calibration = pick('calibration_method');
  const wantsBounces = request.highlight?.kind === 'bounces';
  const wantsCalibration = request.calibration_method !== undefined;

  if (mode.value === 'fast' && mode.source === 'request') {
    if (wantsBounces) {
      throw new JobSettingsConflict('fast_mode_without_bounces',
        'Fast analysis does not count bounces. Choose standard analysis or drop the bounce condition.');
    }
    if (wantsCalibration) {
      throw new JobSettingsConflict('fast_mode_without_calibration',
        'Fast analysis does not calibrate. Choose standard analysis or drop the calibration request.');
    }
  }
  if (mode.value === 'fast' && mode.source !== 'request' && (wantsBounces || wantsCalibration)) {
    // Counting bounces needs the table, so this job alone runs standard analysis.
    overrides.push({ key: 'analysis_mode', from: 'fast', to: 'standard', reason: wantsBounces ? 'bounces_required' : 'calibration_requested' });
    mode.value = 'standard';
    mode.source = 'derived';
  }

  let calibrationMethod: EffectiveJobSettings['calibration_method'] = calibration.value;
  let calibrationSource = calibration.source;
  if (mode.value === 'fast') {
    calibrationMethod = 'none';
    calibrationSource = 'derived';
  }

  let highlight: EffectiveHighlight;
  let highlightSource: SettingSource;
  if (!request.highlight || request.highlight.kind === 'default') {
    highlight = { kind: 'product_default', ...HIGHLIGHT_PRODUCT_DEFAULT };
    highlightSource = 'default';
  } else {
    highlight = request.highlight;
    highlightSource = 'request';
  }

  const preRoll = pick('pre_roll_seconds');
  const postRoll = pick('post_roll_seconds');
  const normalize = pick('normalize_variable_frame_rate');
  const style = pick('scoreboard_style');

  return {
    effective_settings: {
      analysis_mode: mode.value,
      calibration_method: calibrationMethod,
      pre_roll_seconds: preRoll.value,
      post_roll_seconds: postRoll.value,
      normalize_variable_frame_rate: normalize.value,
      scoreboard_style: style.value,
      highlight,
    },
    sources: {
      analysis_mode: mode.source,
      calibration_method: calibrationSource,
      pre_roll_seconds: preRoll.source,
      post_roll_seconds: postRoll.source,
      normalize_variable_frame_rate: normalize.source,
      scoreboard_style: style.source,
      highlight: highlightSource,
    },
    overrides,
    persisted: false,
  };
}
