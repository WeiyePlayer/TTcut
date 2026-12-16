import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import { ANALYSIS_MODE_DEFAULT, appSettingsSchema, scoreboardStyleSchema, type AppSettings } from '../shared/contracts';

export const DEFAULT_SETTINGS: Readonly<AppSettings> = Object.freeze({
  language: 'zh-CN',
  calibration_method: 'automatic',
  pre_roll_seconds: 2.5,
  post_roll_seconds: 1,
  normalize_variable_frame_rate: false,
  scoreboard_style: 'classic',
  analysis_mode: ANALYSIS_MODE_DEFAULT,
});

const defaults = DEFAULT_SETTINGS;

function settingsPath(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

async function writeSettings(settings: AppSettings): Promise<void> {
  const target = settingsPath();
  const temp = `${target}.${process.pid}.tmp`;
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  await rename(temp, target);
}

export async function loadSettings(): Promise<AppSettings> {
  try {
    const raw = JSON.parse(await readFile(settingsPath(), 'utf8')) as Record<string, unknown>;
    const settings = appSettingsSchema.parse({
      language: raw.language === 'en' || raw.language === 'zh-CN' ? raw.language : defaults.language,
      calibration_method: raw.calibration_method === 'automatic' || raw.calibration_method === 'manual'
        ? raw.calibration_method
        : defaults.calibration_method,
      pre_roll_seconds: [1.5, 2.5, 5].includes(Number(raw.pre_roll_seconds))
        ? raw.pre_roll_seconds
        : defaults.pre_roll_seconds,
      post_roll_seconds: [0.5, 1, 2, 4].includes(Number(raw.post_roll_seconds))
        ? raw.post_roll_seconds
        : defaults.post_roll_seconds,
      normalize_variable_frame_rate: typeof raw.normalize_variable_frame_rate === 'boolean'
        ? raw.normalize_variable_frame_rate
        : defaults.normalize_variable_frame_rate,
      ...(typeof raw.mac_hardware_decode === 'boolean' && { mac_hardware_decode: raw.mac_hardware_decode }),
      ...(typeof raw.mac_hardware_encode === 'boolean' && { mac_hardware_encode: raw.mac_hardware_encode }),
      scoreboard_style: scoreboardStyleSchema.safeParse(raw.scoreboard_style).data ?? defaults.scoreboard_style,
      analysis_mode: raw.analysis_mode === 'fast' || raw.analysis_mode === 'standard' ? raw.analysis_mode : defaults.analysis_mode,
    });
    if (Object.hasOwn(raw, 'ball_model_profile')) await writeSettings(settings).catch(() => undefined);
    return settings;
  } catch {
    return { ...defaults };
  }
}

/**
 * Only the settings the user actually configured, as loadSettings would read
 * them. Missing or invalid entries are left out so callers can tell a saved
 * preference from a product default.
 */
export async function loadConfiguredSettings(): Promise<Partial<AppSettings>> {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readFile(settingsPath(), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    raw = parsed as Record<string, unknown>;
  } catch {
    return {};
  }
  const settings = await loadSettings();
  const configured: Partial<AppSettings> = {};
  for (const key of Object.keys(settings) as Array<keyof AppSettings>) {
    if (Object.hasOwn(raw, key) && raw[key] === settings[key]) Object.assign(configured, { [key]: settings[key] });
  }
  return configured;
}

export async function saveSettings(value: unknown): Promise<AppSettings> {
  const settings = appSettingsSchema.parse(value);
  await writeSettings(settings);
  return settings;
}
