import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MtpHelperAdapter } from '../src/main/android-transfer/mtp-helper-adapter';

/** Speaks the helper's JSON-lines protocol: "get" stalls after one progress line until SIGUSR1. */
const FAKE_HELPER = `
const readline = require('node:readline');
let current = null;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
process.on('SIGUSR1', () => {
  if (current !== null) { send({ id: current, ok: false, code: 'ANDROID_TRANSFER_CANCELLED', message: 'cancelled' }); current = null; }
});
send({ ready: true });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const [id, command] = line.split('\\t').map(decodeURIComponent);
  if (command === 'devices') send({ id: Number(id), ok: true, result: { mtp: [{ handle: '1', manufacturer: 'Maker', model: 'Phone', serial: 'S1', vendorId: 1, android: true, busy: false }], iphones: 0, pid: process.pid } });
  else if (command === 'get') { current = Number(id); send({ id: current, progress: 10, total: 100 }); }
  else send({ id: Number(id), ok: true, result: process.pid });
});
`;

describe('MTP helper process adapter', () => {
  let directory: string;
  let helperPath: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'ttcut-fake-helper-'));
    helperPath = path.join(directory, 'helper');
    await writeFile(helperPath, `#!${process.execPath}\n${FAKE_HELPER}`);
    await chmod(helperPath, 0o755);
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  const transfer = (signal = new AbortController().signal) => ({ signal, onProgress: () => undefined });

  it('ends a stalled transfer and starts a fresh helper for the next request', async () => {
    const adapter = new MtpHelperAdapter({ helperPath, stallTimeoutMs: 300 });
    try {
      const session = await adapter.openSession('1');
      const firstPid = await adapter.request<number>('close', ['1']);
      await expect(session.download('5', path.join(directory, 'out'), transfer())).rejects.toMatchObject({ code: 'ANDROID_DEVICE_DISCONNECTED' });
      const secondPid = await adapter.request<number>('close', ['1']);
      expect(secondPid).not.toBe(firstPid);
    } finally {
      adapter.dispose();
    }
  });

  it('cancels the transfer in progress through the helper', async () => {
    const adapter = new MtpHelperAdapter({ helperPath, stallTimeoutMs: 10_000 });
    try {
      const session = await adapter.openSession('1');
      const controller = new AbortController();
      let progressed: () => void = () => undefined;
      const progress = new Promise<void>((resolve) => { progressed = resolve; });
      const download = session.download('5', path.join(directory, 'out'), { signal: controller.signal, onProgress: () => progressed() });
      await progress;
      controller.abort();
      await expect(download).rejects.toMatchObject({ code: 'ANDROID_TRANSFER_CANCELLED' });
    } finally {
      adapter.dispose();
    }
  });

  it('fails pending requests when disposed instead of leaving them waiting', async () => {
    const adapter = new MtpHelperAdapter({ helperPath, stallTimeoutMs: 10_000 });
    const session = await adapter.openSession('1');
    const download = session.download('5', path.join(directory, 'out'), transfer());
    await new Promise((resolve) => setTimeout(resolve, 50));
    adapter.dispose();
    await expect(download).rejects.toMatchObject({ code: 'ANDROID_HELPER_UNAVAILABLE' });
    expect((await adapter.listDevices())[0]).toMatchObject({ kind: 'android', stableId: 'mtp-serial:1:S1' });
    adapter.dispose();
  });

  it('reports a missing helper as unavailable', async () => {
    const adapter = new MtpHelperAdapter({ helperPath: path.join(directory, 'missing') });
    await expect(adapter.listDevices()).rejects.toMatchObject({ code: 'ANDROID_HELPER_UNAVAILABLE' });
  });
});
