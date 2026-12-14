import type { ExportTerminalEvent } from '../export-observers';

export type SendableOutput = { localPath: string; warning: boolean };

/**
 * The finished computer videos an export produced, in output order, or null when nothing may be
 * sent (cancelled, failed without output, or XML only). Only verified results and recovered
 * outputs qualify; recovered ones carry `warning` and need the user's confirmation.
 */
export function sendableOutputs(event: ExportTerminalEvent): SendableOutput[] | null {
  if (event.type === 'batch-export-result') return [{ localPath: event.data.outputPath, warning: false }];
  if (event.type === 'export-result') {
    const data = event.data;
    if (data.kind === 'custom-artifacts') {
      // Only rallies that exported successfully, in rally order; the XML stays on the computer.
      const videos = [...data.rallyVideos].sort((left, right) => left.rallyIndex - right.rallyIndex);
      return videos.length ? videos.map((video) => ({ localPath: video.outputPath, warning: false })) : null;
    }
    return [{ localPath: data.outputPath, warning: Boolean(data.warning) }];
  }
  if (event.code === 'EXPORT_CANCELLED') return null;
  return event.recoveredOutputPath ? [{ localPath: event.recoveredOutputPath, warning: true }] : null;
}

type Entry = {
  /** undefined until the task's terminal event; null when it produced nothing sendable. */
  outputs: SendableOutput[] | null | undefined;
  /** Targets this task was already queued for, so a repeated request never sends twice. */
  sentTo: Map<string, string>;
  pending: Array<(outputs: SendableOutput[] | null) => void>;
};

const MAX_TASKS = 200;

/**
 * Outputs of this run's export tasks, by task id. The renderer names a task, never a path: a
 * send can only carry files Main itself recorded as that task's verified outputs.
 */
export class ExportOutputRegistry {
  private readonly tasks = new Map<string, Entry>();

  private entry(taskId: string): Entry {
    let entry = this.tasks.get(taskId);
    if (!entry) {
      entry = { outputs: undefined, sentTo: new Map(), pending: [] };
      this.tasks.set(taskId, entry);
      while (this.tasks.size > MAX_TASKS) this.tasks.delete(this.tasks.keys().next().value!);
    }
    return entry;
  }

  record(event: ExportTerminalEvent): void {
    const entry = this.entry(event.taskId);
    if (entry.outputs !== undefined) return;
    entry.outputs = sendableOutputs(event);
    for (const resolve of entry.pending.splice(0)) resolve(entry.outputs);
  }

  /** True once the task's terminal event was recorded. */
  finished(taskId: string): boolean {
    return this.tasks.get(taskId)?.outputs !== undefined;
  }

  /** Resolves with the task's outputs once it finishes (immediately if it already has). */
  outputs(taskId: string): Promise<SendableOutput[] | null> {
    const entry = this.entry(taskId);
    if (entry.outputs !== undefined) return Promise.resolve(entry.outputs ?? null);
    return new Promise((resolve) => entry.pending.push(resolve));
  }

  sentJob(taskId: string, targetDigest: string): string | null {
    return this.tasks.get(taskId)?.sentTo.get(targetDigest) ?? null;
  }

  /** Records the send job for a task and phone; 'pending' while waiting for the export to end. */
  markSent(taskId: string, targetDigest: string, jobId: string): void {
    this.entry(taskId).sentTo.set(targetDigest, jobId);
  }

  clearSent(taskId: string, targetDigest: string): void {
    this.tasks.get(taskId)?.sentTo.delete(targetDigest);
  }
}
