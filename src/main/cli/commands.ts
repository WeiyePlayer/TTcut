import { jobSettingsRequestSchema, JobSettingsConflict, resolveJobSettings, HIGHLIGHT_PRODUCT_DEFAULT } from '../../domain/job-settings';
import { CLI_COMMANDS, CLI_PROTOCOL_VERSION, CliError } from '../../shared/cli-protocol';
import type { AppSettings, ComponentStatus, PlatformCompatibility } from '../../shared/contracts';
import type { CliHandlers } from './server';

export type CliCommandDependencies = {
  appVersion: string;
  productName: string;
  platform: NodeJS.Platform;
  arch: string;
  loadSettings(): Promise<AppSettings>;
  loadConfiguredSettings(): Promise<Partial<AppSettings>>;
  defaultSettings: Readonly<AppSettings>;
  inspectComponents(): Promise<ComponentStatus>;
  platformCompatibility(): Promise<PlatformCompatibility>;
};

type FeatureState = 'available' | 'unavailable' | 'not_implemented';
type Feature = { status: FeatureState; reason?: string };

/** Commands this protocol version serves. Later commands are listed as not implemented, never as available. */
const PLANNED_FEATURES = ['custom_scoreboards'] as const;

/** Android phones over USB: Windows (WPD) and macOS (MTP). */
function androidTransferFeature(platform: NodeJS.Platform): Feature {
  return platform === 'win32' || platform === 'darwin'
    ? { status: 'available' }
    : { status: 'unavailable', reason: 'unsupported_platform' };
}

/** Component errors can name install folders under the user's home; the caller gets the reason without them. */
export function redactPaths(text: string | null): string | null {
  if (text === null) return null;
  return text
    // Quoted paths first, so folders with spaces (Program Files, Application Support) go whole.
    .replace(/(['"`])(?:[A-Za-z]:[\\/]|\/)[^'"`]*\1/g, '$1<path>$1')
    .replace(/[A-Za-z]:[\\/][^\s'"`,;)]*/g, '<path>')
    .replace(/(?<![\w.])\/(?:[^\s'"`,;)/]+\/)*[^\s'"`,;)/]+/g, '<path>');
}

export function createCliCommandHandlers(deps: CliCommandDependencies): CliHandlers {
  const version = () => ({
    product: deps.productName,
    app_version: deps.appVersion,
    protocol_version: CLI_PROTOCOL_VERSION,
    platform: deps.platform,
    arch: deps.arch,
  });

  return {
    version,

    async capabilities() {
      const [components, compatibility] = await Promise.all([deps.inspectComponents(), deps.platformCompatibility()]);
      const analysis: Feature = components.analysis.available ? { status: 'available' } : { status: 'unavailable', reason: 'analysis_component_missing' };
      const media: Feature = components.media.available ? { status: 'available' } : { status: 'unavailable', reason: 'media_component_missing' };
      // `cli`: an agent can use it through this command. `desktop`: only in the TTcut window, reported so
      // an agent can explain what the user can do there instead.
      const cli = (feature: Feature) => ({ ...feature, scope: 'cli' as const });
      const desktop = (feature: Feature) => ({ ...feature, scope: 'desktop' as const });
      const features: Record<string, Feature & { scope: 'cli' | 'desktop' }> = {
        settings_resolve: cli({ status: 'available' }),
        // Computer videos: analyze (fast by default; standard when bounces or calibration are asked for),
        // then export separately or merged next to the sources.
        jobs: cli(analysis.status !== 'available' ? analysis : media.status !== 'available' ? media : { status: 'available' }),
        // Finished analyses: list rallies, then render an export plan built from them.
        rallies: cli({ status: 'available' }),
        export_plans: cli(media),
        // The desktop's custom-edit draft: read it, or replace it when the window is not editing it.
        drafts: cli({ status: 'available' }),
        // Frames for marking the table, a drawn check, and corners for job items that wait for them.
        calibration: cli(media),
        // Frames, contact sheets and short clips of a rally, for an agent that can see.
        rally_evidence: cli(media),
        // Matches: players, winners judged by the agent or the user, known scores, review.
        player_scoring: cli({ status: 'available' }),
        // Match exports filtered by winner and bounces, with the score drawn on each point.
        scoreboard_export: cli(media),
        analysis: desktop(analysis),
        export: desktop(media),
        // Find the day's videos on an Android phone, copy them, cut them, and send the videos back.
        phone_transfer_jobs: cli(androidTransferFeature(deps.platform)),
        android_transfer: desktop(androidTransferFeature(deps.platform)),
      };
      for (const name of PLANNED_FEATURES) features[name] = cli({ status: 'not_implemented' });
      return {
        ...version(),
        platform_supported: compatibility.status === 'supported',
        commands: [...CLI_COMMANDS],
        features,
      };
    },

    async doctor() {
      const [components, compatibility] = await Promise.all([deps.inspectComponents(), deps.platformCompatibility()]);
      const checks = [
        { id: 'platform', status: compatibility.status === 'supported' ? 'ok' : 'fail', detail: compatibility.reason },
        { id: 'analysis', status: components.analysis.available ? 'ok' : 'fail', detail: components.analysis.available ? components.analysis.acceleration : redactPaths(components.analysis.detail) },
        { id: 'media', status: components.media.available ? 'ok' : 'fail', detail: components.media.available ? components.media.active_encoder : redactPaths(components.media.detail) },
      ] as const;
      return {
        ...version(),
        healthy: checks.every((check) => check.status === 'ok'),
        checks,
        components: {
          analysis: { available: components.analysis.available, version: components.analysis.version, acceleration: components.analysis.acceleration },
          media: { available: components.media.available, version: components.media.version, active_encoder: components.media.active_encoder },
        },
      };
    },

    async 'settings.show'() {
      const [settings, configured] = await Promise.all([deps.loadSettings(), deps.loadConfiguredSettings()]);
      return {
        settings,
        configured_keys: Object.keys(configured).sort(),
        product_defaults: { ...deps.defaultSettings, highlight: HIGHLIGHT_PRODUCT_DEFAULT },
      };
    },

    async 'settings.resolve'(args) {
      const request = jobSettingsRequestSchema.parse(args);
      const configured = await deps.loadConfiguredSettings();
      try {
        return resolveJobSettings(configured, request, deps.defaultSettings as AppSettings);
      } catch (error) {
        if (error instanceof JobSettingsConflict) throw new CliError('conflict', error.message, { reason: error.reason });
        throw error;
      }
    },
  };
}
