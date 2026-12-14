import path from 'node:path';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i;
// Control characters plus characters invalid on Windows, FAT and common MTP stacks.
const INVALID_CHARACTERS = /[\u0000-\u001f\u007f<>:"/\\|?*]/g;
/** UTF-8 byte budget for a name, below the 255-byte limit of NTFS, APFS, ext4, FAT LFN and MTP. */
export const MAX_NAME_BYTES = 200;

function truncateUtf8(value: string, maxBytes: number): string {
  let result = '';
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes) break;
    result += character;
    bytes += size;
  }
  return result;
}

/**
 * Turns a device-supplied file name into one safe to create on Windows, macOS and Android shared
 * storage. Directory parts, separators and traversal are dropped, reserved names are prefixed, and
 * the extension is preserved within the byte budget.
 */
export function sanitizeFileName(raw: string, fallbackStem = 'video'): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(INVALID_CHARACTERS, '_').normalize('NFC');
  const extension = path.extname(cleaned).replace(/[^A-Za-z0-9.]/g, '').slice(0, 16);
  let stem = (extension ? cleaned.slice(0, -path.extname(cleaned).length) : cleaned)
    .replace(/[. ]+$/, '')
    .replace(/^[. ]+/, '')
    .trim();
  if (!stem) stem = fallbackStem;
  if (WINDOWS_RESERVED.test(stem)) stem = `_${stem}`;
  stem = truncateUtf8(stem, MAX_NAME_BYTES - Buffer.byteLength(extension, 'utf8')).replace(/[. ]+$/, '') || fallbackStem;
  return `${stem}${extension}`;
}

/**
 * Returns `name`, or `name (2)`, `name (3)`, ... — the first that `taken` (compared
 * case-insensitively, as on Windows, macOS and FAT) does not contain.
 */
export function uniqueFileName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((value) => value.normalize('NFC').toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let index = 2; index < 10_000; index += 1) {
    const suffix = ` (${index})`;
    const candidate = `${truncateUtf8(stem, MAX_NAME_BYTES - Buffer.byteLength(suffix + extension, 'utf8'))}${suffix}${extension}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  throw new Error('UNIQUE_NAME_EXHAUSTED');
}
