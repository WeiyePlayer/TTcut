import type { AppEvent } from '../shared/api';

/**
 * Terminal export events (success, recovered output or failure) as Main sends them to the
 * renderer. Observers run synchronously and must not throw into the export path.
 */
export type ExportTerminalEvent = Extract<AppEvent, { type: 'export-result' | 'batch-export-result' | 'error' }>;

const listeners = new Set<(event: ExportTerminalEvent) => void>();

export function onExportTerminal(listener: (event: ExportTerminalEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Called by the export modules for every event they send; only terminal events reach observers. */
export function notifyExportEvent(event: AppEvent): void {
  if (event.type !== 'export-result' && event.type !== 'batch-export-result' && event.type !== 'error') return;
  for (const listener of listeners) {
    try { listener(event); } catch { /* an observer must never break an export */ }
  }
}
