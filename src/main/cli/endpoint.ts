import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cliEndpointDescriptorSchema, type CliEndpointDescriptor } from '../../shared/cli-protocol';

/** Each profile (packaged, beta, development, test user-data-dir) gets its own endpoint. */
function profileHash(userData: string, platform: NodeJS.Platform): string {
  const normalized = platform === 'win32' ? path.win32.resolve(userData).toLowerCase() : path.posix.resolve(userData);
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Windows uses a named pipe. Elsewhere a Unix socket in the per-user temporary
 * directory keeps the path under the 104-byte socket limit.
 */
export function cliEndpointAddress(userData: string, platform: NodeJS.Platform = process.platform, temporaryDirectory = tmpdir()): { transport: 'pipe' | 'unix'; address: string } {
  const hash = profileHash(userData, platform);
  if (platform === 'win32') return { transport: 'pipe', address: `\\\\.\\pipe\\ttcut-cli-${hash}` };
  return { transport: 'unix', address: path.posix.join(temporaryDirectory, `ttcut-cli-${hash}.sock`) };
}

export function cliDescriptorPath(userData: string): string {
  return path.join(userData, 'cli', 'endpoint.json');
}

export function createCliToken(): string {
  return randomBytes(32).toString('hex');
}

/** Only the current user may read the token: the directory is 0700 and the file 0600 where POSIX modes apply. */
export async function writeCliDescriptor(userData: string, descriptor: CliEndpointDescriptor): Promise<void> {
  const target = cliDescriptorPath(userData);
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700).catch(() => undefined);
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(cliEndpointDescriptorSchema.parse(descriptor))}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(temp, target);
}

export async function readCliDescriptor(userData: string): Promise<CliEndpointDescriptor | null> {
  try {
    return cliEndpointDescriptorSchema.parse(JSON.parse(await readFile(cliDescriptorPath(userData), 'utf8')));
  } catch {
    return null;
  }
}

/** Removes the descriptor only if it still belongs to this process. */
export async function removeCliDescriptor(userData: string, pid: number): Promise<void> {
  const current = await readCliDescriptor(userData);
  if (current && current.pid !== pid) return;
  await rm(cliDescriptorPath(userData), { force: true });
}

/** Synchronous form for process exit, when asynchronous work no longer runs. */
export function removeCliDescriptorSync(userData: string, pid: number): void {
  try {
    const current = cliEndpointDescriptorSchema.safeParse(JSON.parse(readFileSync(cliDescriptorPath(userData), 'utf8')));
    if (current.success && current.data.pid !== pid) return;
    rmSync(cliDescriptorPath(userData), { force: true });
  } catch { /* Already gone or unreadable: the command treats it as not running. */ }
}
