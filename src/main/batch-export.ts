import { constants } from 'node:fs';
import { sendTaskEvent, type TaskEventSink } from './task-events';
import { copyFile, link, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { batchExportRequestSchema, type BatchExportRequest, type CutGroup, type VideoMetadata } from '../shared/contracts';
import type { AppEvent } from '../shared/api';
import { createCutGroups, SelectionError } from '../domain/segments';
import { getHistoryStore } from './history';
import { loadSettings } from './settings';
import { resolveUsableMediaComponents } from './components';
import { assertBatchFidelity, batchOutputProfile, batchSegmentDuration, buildBatchSegmentArgs, supportsBatchVideoToolbox } from './batch-media-plan';
import { exportSourceVideo } from './export-source';
import { outputVideoCodec } from '../domain/media-fidelity';
import { buildConcatArgs, buildConcatManifest, type ScoreboardAsset } from './media-plan';
import { assertExportPreconditions, clearExportProgress, runFfmpeg, uniqueOutput, validateExportOutput } from './export';
import { beginTrackedTask, endTrackedTask, markTaskTerminal } from './processes';
import { registerMediaPath } from './media-protocol';
import { logLine } from './logger';
import { resolveWritableOutputDirectory } from './output-location';
import { notifyExportEvent } from './export-observers';

function send(window: TaskEventSink, event: AppEvent): void {
  notifyExportEvent(event);
  sendTaskEvent(window, event);
}

export type MergedSegment = { video: VideoMetadata; group: CutGroup; scoreboard?: ScoreboardAsset | undefined };

/**
 * Renders segments, in order, into one video next to `source`: the output
 * profile, fidelity checks, concatenation and full decode check shared by the
 * desktop batch export and export plans. The caller owns the task slot and
 * deletes the output if the task is cancelled after this returns.
 */
export async function renderMergedVideo(
  window: TaskEventSink,
  taskId: string,
  segments: readonly MergedSegment[],
  target: { source: string; label: string; hardwareEncode: boolean },
  signal: AbortSignal,
): Promise<{ output: string; profile: ReturnType<typeof batchOutputProfile> }> {
  const { source, hardwareEncode } = target;
  const components = await resolveUsableMediaComponents();
  if (!components.ffmpeg || !components.ffprobe || components.mediaEncoder === 'unavailable') {
    throw new Error('MEDIA_COMPONENT_MISSING');
  }
  let temporaryDirectory: string | null = null;
  try {
    const profile = batchOutputProfile(segments[0]!.video, segments.some((segment) => segment.video.audio_codec !== null));
    if (segments.some((segment) => outputVideoCodec(segment.video) === 'hevc')) profile.video_codec = 'hevc';
    for (const segment of segments) assertBatchFidelity(segment.video, profile);
    const requestedDuration = segments.reduce((sum, segment) => sum + segment.group.end - segment.group.start, 0);
    const durations = segments.map((segment) => batchSegmentDuration(segment.group, profile));
    const duration = durations.reduce((sum, value) => sum + value, 0);
    const outputDirectory = await resolveWritableOutputDirectory(source, taskId);
    await assertExportPreconditions(segments[0]!.video.path, outputDirectory, taskId, duration, profile, components.mediaEncoder);
    signal.throwIfAborted();
    temporaryDirectory = await mkdtemp(path.join(outputDirectory, `.ttcut-batch-${taskId}-`));
    const { ffmpeg, mediaEncoder } = components;
    // The concat step copies packets. Reordering must be consistent across all segments.
    const minimumReorderedFrames = 5;
    const shortSegment = durations.some(seconds => Math.round(seconds * profile.fps) < minimumReorderedFrames);
    const renderBatch = async (directory: string, videoToolbox: boolean) => {
      let disableBFrames = shortSegment;
      const hardwareHEVC = videoToolbox && outputVideoCodec(profile) === 'hevc';
      const names: string[] = [];
      let elapsed = 0;
      while (names.length < segments.length) {
        const index = names.length;
        const segment = segments[index]!;
        signal.throwIfAborted();
        const name = `segment-${String(index).padStart(6, '0')}.mp4`;
        const segmentPath = path.join(directory, name);
        await runFfmpeg(window, taskId, ffmpeg,
          buildBatchSegmentArgs(segment.video, profile, segment.group, segmentPath, mediaEncoder, videoToolbox, disableBFrames, segment.scoreboard),
          durations[index]!, 'cutting-and-exporting', { segmentIndex: index + 1 }, {
            startPercent: elapsed / duration * 85,
            endPercent: (elapsed + durations[index]!) / duration * 85,
          });
        const result = await validateExportOutput(segmentPath, { targetSeconds: durations[index]!, segmentCount: 1 }, profile, 'normalized', signal);
        if (hardwareHEVC && !disableBFrames && result.metadata.frame_count != null
          && result.metadata.frame_count < minimumReorderedFrames) {
          // Sparse input may produce fewer frames than the CFR target. Overwrite the staged files from index zero.
          disableBFrames = true;
          names.length = 0;
          elapsed = 0;
          continue;
        }
        names.push(name);
        elapsed += durations[index]!;
      }
      const manifest = path.join(directory, 'segments.ffconcat');
      await writeFile(manifest, buildConcatManifest(names, durations), 'utf8');
      const partial = path.join(directory, 'combined.mp4');
      await runFfmpeg(window, taskId, ffmpeg, buildConcatArgs(manifest, partial, profile), duration,
        'concatenating', undefined, { startPercent: 85, endPercent: 95 });
      const validation = await validateExportOutput(partial, { targetSeconds: duration, segmentCount: 1 }, profile, 'normalized', signal);
      await validateExportOutput(partial, { targetSeconds: requestedDuration, segmentCount: segments.length }, profile, 'normalized', signal);
      if (Math.abs(validation.metadata.fps - profile.fps) > profile.fps * 0.001) throw new Error('EXPORT_FRAME_RATE_MISMATCH');
      // Decode the entire output, not just its header or first frame, before publishing success.
      await runFfmpeg(window, taskId, ffmpeg,
        ['-hide_banner', '-v', 'error', '-xerror', '-i', partial, '-map', '0:v:0', '-map', '0:a?',
          '-f', 'null', '-progress', 'pipe:1', '-nostats', '-'],
        duration, 'validating', undefined, { startPercent: 95, endPercent: 99 });
      return partial;
    };
    const videoToolbox = hardwareEncode && supportsBatchVideoToolbox(profile)
      && segments.every(({ video }) => supportsBatchVideoToolbox(video));
    let partial: string;
    try {
      partial = await renderBatch(temporaryDirectory, videoToolbox);
    } catch (error) {
      signal.throwIfAborted();
      const encoderFailure = error instanceof Error && 'stderrTail' in error
        && typeof error.stderrTail === 'string' && /(?:h264|hevc)_videotoolbox/i.test(error.stderrTail);
      const invalidVideo = error instanceof Error && (error.message.startsWith('EXPORT_METADATA_MISMATCH:')
        || ['EXPORT_FRAME_RATE_MISMATCH', 'EXPORT_TIMESTAMP_INVALID', 'EXPORT_BIT_DEPTH_MISMATCH',
          'EXPORT_CHROMA_MISMATCH', 'EXPORT_HDR_MISMATCH', 'EXPORT_HDR_METADATA_LOST'].includes(error.message));
      if (!videoToolbox || !(encoderFailure || invalidVideo)) throw error;
      // Concatenation copies the video stream, so never mix hardware and software segments.
      await logLine(taskId, 'WARN', `VideoToolbox batch failed. Retrying in software. ${String(error)}`).catch(() => undefined);
      await rm(temporaryDirectory, { recursive: true, force: true });
      temporaryDirectory = await mkdtemp(path.join(outputDirectory, `.ttcut-batch-${taskId}-`));
      partial = await renderBatch(temporaryDirectory, false);
    }
    signal.throwIfAborted();
    let output: string;
    for (;;) {
      output = await uniqueOutput(source, target.label, outputDirectory);
      signal.throwIfAborted();
      try {
        // Both paths are on the output volume. A hard link publishes atomically without
        // overwriting an existing file; non-link filesystems use exclusive copying.
        try { await link(partial, output); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
          await copyFile(partial, output, constants.COPYFILE_EXCL);
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    if (signal.aborted) {
      await rm(output, { force: true });
      signal.throwIfAborted();
    }
    return { output, profile };
  } finally {
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true }).catch(async (error) => {
      await logLine(taskId, 'WARN', `Could not clean batch temporary files: ${String(error)}`).catch(() => undefined);
    });
  }
}

async function executeBatchExport(window: TaskEventSink, taskId: string, request: BatchExportRequest, signal: AbortSignal) {
  let terminal: AppEvent = { type: 'error', taskId, code: 'EXPORT_FAILED', message: 'Batch export did not complete' };
  try {
    const hardwareEncode = process.platform === 'darwin' && (await loadSettings()).mac_hardware_encode === true;
    const records = await Promise.all(request.items.map((item) => getHistoryStore().open(item.analysis_id)));
    signal.throwIfAborted();
    // Cached analyses from an earlier failed individual export may still be deferred.
    // Retain them as analysis history, without attaching the batch video to each source.
    for (const record of records.filter((record) => record.visible_in_history === false)) {
      await getHistoryStore().markVisible(record.id, 'analysis');
    }
    const skippedAnalysisIds: string[] = [];
    const segments: Array<{ video: VideoMetadata; group: CutGroup }> = [];
    for (const [index, record] of records.entries()) {
      let groups: CutGroup[];
      try {
        groups = [...createCutGroups(record.analysis, request.items[index]!.selection)]
          .sort((left, right) => left.start - right.start);
      } catch (error) {
        if (!(error instanceof SelectionError) || !['NO_RALLIES', 'NO_HIGHLIGHTS'].includes(error.code)) throw error;
        groups = [];
      }
      if (!groups.length) {
        skippedAnalysisIds.push(record.id);
        continue;
      }
      const video = await exportSourceVideo(record.analysis, signal);
      signal.throwIfAborted();
      for (const group of groups) segments.push({ video, group });
    }
    if (!segments.length) throw new Error('BATCH_EXPORT_EMPTY');
    const first = records.find((record) => !skippedAnalysisIds.includes(record.id))!;
    // The merged video is named and placed after the first record that contributes segments.
    const { output, profile } = await renderMergedVideo(window, taskId, segments, {
      source: first.analysis.source_video?.path ?? first.source.path, label: '合并集锦', hardwareEncode,
    }, signal);
    terminal = { type: 'batch-export-result', taskId, data: {
      outputPath: output, mediaUrl: registerMediaPath(output),
      width: profile.width, height: profile.height, skippedAnalysisIds,
    } };
    await logLine(taskId, 'INFO', `Batch export completed: ${output}; segments=${segments.length}; skipped=${skippedAnalysisIds.length}`).catch(() => undefined);
  } catch (error) {
    const message = String(error);
    const code = signal.aborted ? 'EXPORT_CANCELLED'
      : (error as { exportCode?: string }).exportCode ?? (error instanceof Error ? error.message : 'EXPORT_FAILED');
    terminal = { type: 'error', taskId, code, message };
    await logLine(taskId, 'ERROR', `Batch export failed: ${message}`).catch(() => undefined);
  } finally {
    if (signal.aborted && terminal.type === 'batch-export-result') {
      await rm(terminal.data.outputPath, { force: true }).catch(() => undefined);
      terminal = { type: 'error', taskId, code: 'EXPORT_CANCELLED', message: 'Batch export cancelled' };
    }
    clearExportProgress(taskId);
    markTaskTerminal(taskId);
    endTrackedTask(taskId);
  }
  send(window, terminal);
}

export async function startBatchExport(window: TaskEventSink, rawRequest: unknown): Promise<string> {
  const request = batchExportRequestSchema.parse(rawRequest);
  const taskId = randomUUID();
  // Reserve the task slot before asynchronous history/component reads.
  const controller = beginTrackedTask(taskId);
  setImmediate(() => { void executeBatchExport(window, taskId, request, controller.signal); });
  return taskId;
}
