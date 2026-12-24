import path from 'node:path';
import { access, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { app } from 'electron';
import { MOBILENET_V4_DUAL, TABLENET_D2, type ComponentStatus, type FastView } from '../../shared/contracts';

export function macRuntimeRoot(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(app.getAppPath(), '.runtime', 'macos');
}
let verified: Promise<void> | undefined;
let verifiedDigests = new Map<string, string>();
/** Weights of each fast-mode view's Core ML model and of TableNet D2, as listed in the runtime manifest. */
export const MAC_FAST_MODEL_WEIGHTS: Record<FastView, string> = {
  center_4x3: `Models/${MOBILENET_V4_DUAL.views.center_4x3.coreml_filename}/weights/weight.bin`,
  full_frame: `Models/${MOBILENET_V4_DUAL.views.full_frame.coreml_filename}/weights/weight.bin`,
};
export const MAC_TABLE_MODEL_WEIGHTS = `Models/${TABLENET_D2.coreml_filename}/weights/weight.bin`;
const FAST_POLICY = `Policies/${MOBILENET_V4_DUAL.policy_filename}`;
const manifestSchema = z.object({
  schema_version: z.literal(1), architecture: z.literal('arm64'), minimum_os: z.literal('15.0'),
  files: z.array(z.object({ path: z.string().min(1), bytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1),
}).strict();
export function verifyMacRuntime(): Promise<void> {
  verified ??= (async () => {
    const root = macRuntimeRoot();
    await Promise.all(['TTcutWorker', 'TTcutMediaWorker', 'ffmpeg', 'ffprobe'].map((name) => access(path.join(root, 'bin', name), constants.X_OK)));
    const manifest = manifestSchema.parse(JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')));
    const listed = new Set(manifest.files.map((file) => file.path));
    const required = ['bin/TTcutWorker', 'bin/TTcutMediaWorker', 'bin/ffmpeg', 'bin/ffprobe',
      'Models/BlurBall.mlmodelc/weights/weight.bin', MAC_TABLE_MODEL_WEIGHTS,
      MAC_FAST_MODEL_WEIGHTS.center_4x3, MAC_FAST_MODEL_WEIGHTS.full_frame, FAST_POLICY];
    if (listed.size !== manifest.files.length || required.some((file) => !listed.has(file))) throw new Error('BUNDLED_RUNTIME_MANIFEST_INVALID');
    // The decoder policy is bound to the fast-mode checkpoint; never accept another one.
    if (manifest.files.find((file) => file.path === FAST_POLICY)?.sha256 !== MOBILENET_V4_DUAL.config_sha256) throw new Error('BUNDLED_RUNTIME_MANIFEST_INVALID');
    // The retired models and C3 policy must not ship next to the new ones.
    if ([...listed].some((file) => /^Models\/(Table|MobileNetV4)\.mlmodelc\//.test(file) || file.startsWith('Policies/rally_decoder_v4_'))) {
      throw new Error('BUNDLED_RUNTIME_MANIFEST_INVALID');
    }
    const rootPrefix = `${root}${path.sep}`;
    let cursor = 0;
    const workers = Math.min(6, manifest.files.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < manifest.files.length) {
        const file = manifest.files[cursor++]!;
        const full = path.resolve(root, file.path);
        if (!full.startsWith(rootPrefix)) throw new Error('BUNDLED_RUNTIME_MANIFEST_INVALID');
        const info = await stat(full);
        if (info.size !== file.bytes) throw new Error(`BUNDLED_RESOURCE_CORRUPT: ${file.path}`);
        const bytes = await readFile(full);
        if (bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
          throw new Error(`BUNDLED_RESOURCE_CORRUPT: ${file.path}`);
        }
      }
    }));
    verifiedDigests = new Map(manifest.files.map((file) => [file.path, file.sha256]));
  })().catch((error) => { verified = undefined; throw Object.assign(error, { code: 'BUNDLED_COMPONENT_MISSING' }); });
  return verified;
}
/** SHA-256 of a verified runtime file, for analysis provenance. */
export async function macRuntimeFileSha256(relativePath: string): Promise<string> {
  await verifyMacRuntime();
  const digest = verifiedDigests.get(relativePath);
  if (!digest) throw Object.assign(new Error(`BUNDLED_RESOURCE_CORRUPT: ${relativePath}`), { code: 'BUNDLED_COMPONENT_MISSING' });
  return digest;
}
export async function inspectMacComponents(): Promise<ComponentStatus> {
  const error = await verifyMacRuntime().then(() => null, (error: Error) => error.message);
  return {
    analysis: { available: !error, version: 'Core ML · BlurBall FP16 + TableNet D2', path: macRuntimeRoot(), acceleration: error ? 'unavailable' : 'coreml', detail: error },
    media: { available: !error, version: 'FFmpeg · x264 / x265', path: macRuntimeRoot(), active_encoder: error ? 'unavailable' : 'libx264', x264_available: !error, detail: error },
  };
}
export async function macMediaComponents() {
  await verifyMacRuntime();
  return { ffmpeg: path.join(macRuntimeRoot(), 'bin', 'ffmpeg'), ffprobe: path.join(macRuntimeRoot(), 'bin', 'ffprobe'), mediaEncoder: 'libx264' as const };
}
