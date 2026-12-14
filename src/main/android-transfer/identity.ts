import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AdapterDevice } from './adapter';

/**
 * Device identity for send-back targets. Names, models and USB ports are never identity: only the
 * system's stable id, keyed with a per-install secret so the stored digest cannot be read back as
 * a serial number.
 */

export async function loadIdentitySecret(directory: string): Promise<Buffer> {
  const file = path.join(directory, 'android-identity.key');
  const existing = await readFile(file).catch(() => null);
  if (existing && existing.length === 32) return existing;
  const secret = randomBytes(32);
  await mkdir(directory, { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, secret, { mode: 0o600 });
  await rename(temporary, file);
  return secret;
}

export function identityDigest(stableId: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(`android-device\0${stableId}`).digest('hex');
}

export type ResolvedIdentity = {
  digest: string | null;
  /** Short display tag that distinguishes two devices of the same model. */
  tag: string | null;
  trusted: boolean;
};

/**
 * Resolves identities for every connected device at once: a device whose stable id is missing or
 * shared with another connected device is untrusted and cannot be a send-back target without the
 * user choosing it again.
 */
export function resolveIdentities(devices: AdapterDevice[], secret: Buffer): Map<string, ResolvedIdentity> {
  const counts = new Map<string, number>();
  for (const device of devices) {
    if (device.stableId) counts.set(device.stableId, (counts.get(device.stableId) ?? 0) + 1);
  }
  const result = new Map<string, ResolvedIdentity>();
  for (const device of devices) {
    if (!device.stableId) {
      result.set(device.handle, { digest: null, tag: null, trusted: false });
      continue;
    }
    const digest = identityDigest(device.stableId, secret);
    result.set(device.handle, {
      digest,
      tag: digest.slice(0, 4).toUpperCase(),
      trusted: counts.get(device.stableId) === 1,
    });
  }
  return result;
}
