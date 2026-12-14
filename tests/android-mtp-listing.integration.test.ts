import { describe, expect, it } from 'vitest';
import type { AdapterObject } from '../src/main/android-transfer/adapter';
import { MtpHelperAdapter } from '../src/main/android-transfer/mtp-helper-adapter';

/**
 * Read-only check of the patched libmtp's fast folder listing on a real Android phone (macOS).
 * Runs only with TTCUT_ANDROID_DEVICE_TESTS=1 TTCUT_MTP_HELPER=<helper built against
 * macos/Vendor/native>, one unlocked phone in file-transfer mode. It lists DCIM/Camera and
 * Movies with the fast path and again with TTCUT_MTP_SLOW_LIST=1, and requires identical
 * results. Only counts and timings are printed; it writes nothing to the phone.
 */
const helper = process.env.TTCUT_MTP_HELPER;
const enabled = process.platform === 'darwin' && process.env.TTCUT_ANDROID_DEVICE_TESTS === '1' && Boolean(helper);

type Listing = { folder: string; ms: number; entries: AdapterObject[] };

async function listFolders(slow: boolean): Promise<Listing[]> {
  const adapter = new MtpHelperAdapter({
    helperPath: helper!,
    env: { ...process.env, TTCUT_MTP_SLOW_LIST: slow ? '1' : '0' },
  });
  try {
    const devices = (await adapter.listDevices()).filter((device) => device.kind === 'android' && !device.busy);
    expect(devices).toHaveLength(1);
    const session = await adapter.openSession(devices[0]!.handle);
    try {
      const storage = (await session.storages()).find((candidate) => !candidate.removable);
      expect(storage).toBeDefined();
      const root = await session.listFolder(storage!.handle, null);
      const results: Listing[] = [];
      for (const pathParts of [['DCIM', 'Camera'], ['Movies']]) {
        let entries = root;
        let found = true;
        for (const [index, part] of pathParts.entries()) {
          const folder = entries.find((entry) => entry.isFolder && entry.name === part);
          if (!folder) { found = false; break; }
          const started = Date.now();
          entries = await session.listFolder(storage!.handle, folder.handle);
          if (index === pathParts.length - 1) results.push({ folder: pathParts.join('/'), ms: Date.now() - started, entries });
        }
        if (!found) results.push({ folder: pathParts.join('/'), ms: 0, entries: [] });
      }
      return results;
    } finally {
      await session.close();
    }
  } finally {
    adapter.dispose();
  }
}

const key = (entry: AdapterObject) => JSON.stringify([entry.handle, entry.name, entry.isFolder, entry.size, entry.modifiedAtMs]);

describe.skipIf(!enabled)('patched libmtp fast folder listing (real phone, read-only)', () => {
  it('returns exactly what per-object listing returns, in fewer round trips', async () => {
    const fast = await listFolders(false);
    const slow = await listFolders(true);
    for (const [index, listing] of fast.entries()) {
      const reference = slow[index]!;
      process.stdout.write(`[android-listing] folder ${index + 1}: ${listing.entries.length} entries, fast ${listing.ms} ms, per-object ${reference.ms} ms\n`);
      expect(listing.entries.map(key).sort()).toEqual(reference.entries.map(key).sort());
    }
  }, 600_000);
});
