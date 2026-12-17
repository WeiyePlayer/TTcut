import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { CLI_JOB_MAX_INPUTS } from '../../domain/cli-jobs';
import { isSupportedVideoFileName } from '../../domain/video-input';

export type JobInputFile = { path: string; name: string; size: number; modified_ms: number };
export type RejectedInput = {
  input: string;
  reason: 'not_found' | 'not_absolute' | 'unsupported_type' | 'empty_file' | 'ttcut_output' | 'empty_directory' | 'duplicate' | 'too_many_files';
};

const MAX_DIRECTORY_DEPTH = 8;

/** Videos TTcut wrote itself (`<name>_TTcut_<label>.mp4`), partial files and hidden files are not inputs. */
export function isTtcutOutputName(name: string): boolean {
  return name.startsWith('.') || /_TTcut(?:_[^\\/]*)?\.mp4$/i.test(name);
}

function identity(filePath: string, platform: NodeJS.Platform): string {
  return platform === 'win32' || platform === 'darwin' ? filePath.toLowerCase() : filePath;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * Expands the named files and folders into videos, keeping the order the user
 * gave and sorting folder contents by name. Links are followed to their target
 * so one video is never processed twice.
 */
export async function resolveJobInputs(inputs: readonly string[], recursive: boolean, platform: NodeJS.Platform = process.platform): Promise<{ files: JobInputFile[]; rejected: RejectedInput[] }> {
  const files: JobInputFile[] = [];
  const rejected: RejectedInput[] = [];
  const seen = new Set<string>();

  const addFile = async (input: string, filePath: string, fromDirectory: boolean): Promise<void> => {
    const name = path.basename(filePath);
    if (!isSupportedVideoFileName(name)) {
      if (!fromDirectory) rejected.push({ input, reason: 'unsupported_type' });
      return;
    }
    if (isTtcutOutputName(name)) {
      rejected.push({ input: fromDirectory ? filePath : input, reason: 'ttcut_output' });
      return;
    }
    const resolved = await realpath(filePath).catch(() => null);
    const info = resolved ? await stat(resolved).catch(() => null) : null;
    if (!resolved || !info?.isFile()) {
      rejected.push({ input: fromDirectory ? filePath : input, reason: 'not_found' });
      return;
    }
    if (info.size <= 0) {
      rejected.push({ input: fromDirectory ? filePath : input, reason: 'empty_file' });
      return;
    }
    const key = identity(resolved, platform);
    if (seen.has(key)) {
      rejected.push({ input: fromDirectory ? filePath : input, reason: 'duplicate' });
      return;
    }
    if (files.length >= CLI_JOB_MAX_INPUTS) {
      rejected.push({ input: fromDirectory ? filePath : input, reason: 'too_many_files' });
      return;
    }
    seen.add(key);
    files.push({ path: resolved, name, size: info.size, modified_ms: info.mtimeMs });
  };

  const walk = async (input: string, directory: string, depth: number): Promise<number> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const sorted = entries.filter((entry) => !entry.name.startsWith('.')).sort((a, b) => collator.compare(a.name, b.name));
    let found = 0;
    for (const entry of sorted) {
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        // `<name>_TTcut_自定义` folders hold rally videos TTcut exported.
        if (recursive && depth < MAX_DIRECTORY_DEPTH && !/_TTcut(?:_|$)/i.test(entry.name)) found += await walk(input, child, depth + 1);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const before = files.length;
        await addFile(input, child, true);
        found += files.length - before;
      }
    }
    return found;
  };

  for (const input of inputs) {
    // The agent runs elsewhere; a relative path would depend on TTcut's working folder.
    if (!path.isAbsolute(input)) {
      rejected.push({ input, reason: 'not_absolute' });
      continue;
    }
    const info = await stat(input).catch(() => null);
    if (!info) rejected.push({ input, reason: 'not_found' });
    else if (info.isDirectory()) {
      if (await walk(input, input, 0) === 0) rejected.push({ input, reason: 'empty_directory' });
    } else await addFile(input, input, false);
  }
  return { files, rejected };
}
