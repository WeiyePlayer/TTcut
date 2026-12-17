// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import provenance from './fixtures/hybrid-provenance.json';
import { CliError } from '../src/shared/cli-protocol';
import { analysisResultSchema, type AnalysisResultV1, type AppSettings, type ComponentStatus } from '../src/shared/contracts';
import type { AppEvent } from '../src/shared/api';
import { phoneDay, classifyPhoneVideo, fileNameTime } from '../src/domain/phone-scan';
import { AndroidTransferController } from '../src/main/android-transfer/controller';
import { MockAndroidAdapter } from '../src/main/android-transfer/mock-adapter';
import { createJobCommandHandlers } from '../src/main/cli/job-commands';
import { CliJobManager, jobView } from '../src/main/cli/jobs';
import { CliPhone } from '../src/main/cli/phone-commands';
import type { EvidenceStore } from '../src/main/cli/evidence';
import type { TaskEventSink } from '../src/main/task-events';

const defaults: AppSettings = {
  language: 'zh-CN', calibration_method: 'automatic', pre_roll_seconds: 2.5, post_roll_seconds: 1,
  normalize_variable_frame_rate: false, scoreboard_style: 'classic', analysis_mode: 'standard',
};
const components: ComponentStatus = {
  analysis: { available: true, version: '1', path: null, acceleration: 'cpu', detail: null },
  media: { available: true, version: '1', path: null, active_encoder: 'libx264', x264_available: true, detail: null },
};
const analysis: AnalysisResultV1 = analysisResultSchema.parse({
  schema_version: 3,
  video: { path: 'v.mp4', duration_seconds: 200, width: 1280, height: 720, fps: 30, variable_frame_rate: false, video_codec: 'h264', audio_codec: null, container: 'mp4' },
  rally_recognition: structuredClone(provenance),
  rallies: [{ id: 'rally_001', index: 1, start_time_seconds: 10, end_time_seconds: 14, bounce_count: 9 }],
  bounce_times_seconds: [10.4, 10.8, 11.2, 11.6, 12, 12.4, 12.8, 13.2, 13.6],
  excluded_fragments: [],
});

/** 2026-12-17 14:00 local time. */
const NOW = new Date(2026, 11, 17, 14, 0, 0);
const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0, 0).getTime();
const bytes = (size: number, fill = 1) => Buffer.alloc(size, fill);

async function until(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('phone scan rules', () => {
  it('fixes the local day at request time and never dates a file by its modification time alone', () => {
    const day = phoneDay('today', NOW)!;
    expect(day.date).toBe('2026-12-17');
    expect(day.to.getTime() - day.from.getTime()).toBe(24 * 3600 * 1000);
    expect(phoneDay('yesterday', NOW)!.date).toBe('2026-12-16');
    expect(phoneDay('2026-02-30', NOW)).toBeNull();
    const video = { storage: '内部存储', folder: 'DCIM/Camera', name: 'a.mp4', size: 1, capturedAtMs: null, modifiedAtMs: null };
    expect(classifyPhoneVideo({ ...video, capturedAtMs: at(17, 0) }, day)).toEqual({ kind: 'matched', atMs: at(17, 0), source: 'capture_time' });
    expect(classifyPhoneVideo({ ...video, capturedAtMs: at(18, 0) }, day)).toEqual({ kind: 'excluded', reason: 'other_day' });
    expect(classifyPhoneVideo({ ...video, modifiedAtMs: at(17, 9) }, day)).toEqual({ kind: 'uncertain', reason: 'only_modified_time' });
    expect(classifyPhoneVideo(video, day)).toEqual({ kind: 'uncertain', reason: 'no_time' });
    expect(classifyPhoneVideo({ ...video, folder: 'Movies/TTcut', capturedAtMs: at(17, 9) }, day)).toEqual({ kind: 'excluded', reason: 'ttcut_output' });
    expect(classifyPhoneVideo({ ...video, name: '.pending-1-a.mp4', capturedAtMs: at(17, 9) }, day)).toEqual({ kind: 'excluded', reason: 'temporary' });
  });

  it('dates a video by the camera file name when the phone gives no capture time', () => {
    const day = phoneDay('today', NOW)!;
    const video = { storage: '内部存储', folder: 'DCIM/Camera', size: 1, capturedAtMs: null, modifiedAtMs: at(17, 9) };
    for (const name of ['VID_20261217_101500.mp4', '20261217_101500.mp4', 'VID20261217101500.mp4', 'Screenrecorder-2026-12-17-10-15-00-123.mp4']) {
      expect(classifyPhoneVideo({ ...video, name }, day), name).toEqual({ kind: 'matched', atMs: new Date(2026, 11, 17, 10, 15, 0).getTime(), source: 'file_name' });
    }
    expect(classifyPhoneVideo({ ...video, name: 'VID_20261217.mp4' }, day)).toEqual({ kind: 'matched', atMs: new Date(2026, 11, 17).getTime(), source: 'file_name' });
    // Copied today, shot two years ago: the name wins over the modification time.
    expect(classifyPhoneVideo({ ...video, name: 'VID_20241019_161550.mp4' }, day)).toEqual({ kind: 'excluded', reason: 'other_day' });
    // A capture time still beats the name.
    expect(classifyPhoneVideo({ ...video, name: 'VID_20241019_161550.mp4', capturedAtMs: at(17, 8) }, day)).toMatchObject({ kind: 'matched', source: 'capture_time' });
    expect(fileNameTime('PXL_20261217_021500123.mp4')).toBe(Date.UTC(2026, 11, 17, 2, 15, 0));
    for (const name of ['mmexport1785752902707.mp4', 'VID_20260231_101500.mp4', 'clip_120261217.mp4', 'a.mp4']) {
      expect(fileNameTime(name), name).toBeNull();
    }
    expect(classifyPhoneVideo({ ...video, name: 'mmexport1785752902707.mp4' }, day)).toEqual({ kind: 'uncertain', reason: 'only_modified_time' });
  });
});

describe('ttcut phone', () => {
  let root: string;
  let adapter: MockAndroidAdapter;
  let controller: AndroidTransferController;
  let manager: CliJobManager;
  let phone: CliPhone;
  let exportCount = 0;

  /** Analysis finds one 9-bounce rally; export writes a small real video next to the source. */
  const emit = (sink: TaskEventSink, event: AppEvent) => {
    if ('kind' in sink && sink.kind === 'task-event-listener') setImmediate(() => sink.emit(event));
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'ttcut-cli-phone-'));
    adapter = new MockAndroidAdapter();
    adapter.chunkSize = 4096;
    adapter.addDevice('phone', { manufacturer: 'Xiaomi', model: '14', stableId: 'serial-1', storages: { internal: { label: '内部共享存储空间', freeBytes: 1024 ** 3 } } });
    adapter.addFile('phone', 'internal', 'DCIM/Camera/VID_afternoon.mp4', bytes(9000, 2), { capturedAtMs: at(17, 13) });
    adapter.addFile('phone', 'internal', 'DCIM/Camera/VID_morning.mp4', bytes(9000, 3), { capturedAtMs: at(17, 9) });
    adapter.addFile('phone', 'internal', 'DCIM/Camera/VID_yesterday.mp4', bytes(100), { capturedAtMs: at(16, 20) });
    adapter.addFile('phone', 'internal', 'Movies/TTcut/VID_morning_TTcut_精彩回合.mp4', bytes(100), { capturedAtMs: at(17, 10) });
    adapter.addFile('phone', 'internal', 'Movies/WeChat/forwarded.mp4', bytes(100), { modifiedAtMs: at(17, 11) });
    adapter.addFile('phone', 'internal', 'DCIM/Camera/.pending-1-VID.mp4', bytes(100), { capturedAtMs: at(17, 12) });
    controller = new AndroidTransferController({
      adapter,
      stateDirectory: path.join(root, 'state'),
      importRoot: () => path.join(root, 'Imports'),
      emit: () => undefined,
      log: () => undefined,
      pollIntervalMs: 60_000,
    });
    exportCount = 0;
    manager = new CliJobManager({
      directory: path.join(root, 'jobs'),
      startAnalysis: async (sink, options) => {
        emit(sink, { type: 'analysis-result', taskId: 't', analysisId: `analysis-${path.basename(options.videoPath)}`, data: { ...analysis, video: { ...analysis.video, path: options.videoPath } } });
        return 't';
      },
      startExport: async (sink, request) => {
        exportCount += 1;
        const output = path.join(root, 'Imports', `${request.analysis_id}_${request.mode_label}.mp4`);
        await writeFile(output, bytes(5000, 7));
        emit(sink, { type: 'export-result', taskId: 'e', data: { taskId: 'e', analysisId: request.analysis_id, outputPath: output, outputName: path.basename(output), mediaUrl: 'x', timing: {} as never } });
        return 'e';
      },
      startPlanExport: async () => { throw new Error('unused'); },
      cancelTask: () => undefined,
      hasActiveTasks: () => false,
      loadAnalysis: async () => ({ analysis, analyzed_at: '2026-12-17T06:00:00.000Z' }),
      sendToPhone: async (target, files) => {
        await controller.load();
        return controller.sends.enqueue({ targetDigest: target.digest, targetLabel: target.label, storageLabel: target.storage_label, files });
      },
    });
    await manager.load();
    let ids = 0;
    phone = new CliPhone({ controller: () => controller, manager, evidence: { createSet: async () => root } as unknown as EvidenceStore, now: () => NOW, createId: () => `${++ids}` });
  });

  afterEach(async () => {
    await controller.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const handler = phone.handlers()[name as keyof ReturnType<CliPhone['handlers']>]!;
    return await handler(args) as Record<string, any>;
  };
  const importStatus = async (importId: string) => (await call('phone.status', { import_id: importId })).status as string;
  const jobs = () => createJobCommandHandlers({
    manager,
    loadConfiguredSettings: async () => ({}),
    defaultSettings: defaults,
    inspectComponents: async () => components,
    createJobId: () => 'job_1',
    phoneImport: (id) => phone.importForJob(id),
  });

  it('copies the day\'s videos, cuts them and sends the videos back to the same phone once', async () => {
    expect(await call('phone.devices')).toMatchObject({ status: 'ready', next_action: null, devices: [{ name: 'Xiaomi 14', trusted: true }] });
    const scan = await call('phone.scan');
    // Shooting order; TTcut's own outputs, temporary files and other days are left out, a file dated only by modification is offered as uncertain.
    expect(scan.videos.map((video: { ref: string; name: string }) => [video.ref, video.name])).toEqual([['v1', 'VID_morning.mp4'], ['v2', 'VID_afternoon.mp4']]);
    expect(scan.uncertain).toEqual([expect.objectContaining({ ref: 'v3', name: 'forwarded.mp4', reason: 'only_modified_time' })]);
    expect(scan.excluded).toEqual({ other_day: 1, ttcut_output: 1, temporary: 1 });
    expect(scan.day).toMatchObject({ date: '2026-12-17' });

    const started = await call('phone.import', { scan_id: scan.scan_id, request_id: 'today-1' });
    expect(started).toMatchObject({ duplicate: false, phone: 'Xiaomi 14', send_back_to: { phone: 'Xiaomi 14', storage: '内部共享存储空间' } });
    expect(await call('phone.import', { scan_id: scan.scan_id, request_id: 'today-1' })).toMatchObject({ duplicate: true, import_id: started.import_id });
    await expect(jobs()['jobs.submit']!({ phone_import: started.import_id })).rejects.toMatchObject({ code: 'conflict' });
    await until(async () => await importStatus(started.import_id) !== 'importing', 'import');
    const status = await call('phone.status', { import_id: started.import_id });
    expect(status).toMatchObject({ status: 'finished', ready: 2, next_action: 'create_job' });
    expect(await readFile(status.ready_paths[0])).toEqual(bytes(9000, 3));

    const submitted = await jobs()['jobs.submit']!({ phone_import: started.import_id, settings: { highlight: { kind: 'bounces', op: 'gt', value: 7 } } }) as ReturnType<typeof jobView>;
    expect(submitted.phone).toMatchObject({ target: 'Xiaomi 14', status: 'waiting_for_export' });
    await manager.whenIdle();
    await until(() => jobView(manager.get('job_1')!).phone?.status === 'saved', 'phone send');
    const done = jobView(manager.get('job_1')!);
    expect(done).toMatchObject({ status: 'completed', next_action: null, phone: { saved: 2, folder: 'Movies/TTcut' } });
    expect(done.outputs.every((output) => output.phone?.status === 'saved' && output.phone.path?.startsWith('Movies/TTcut/'))).toBe(true);
    expect(adapter.filesIn('phone', 'internal', 'Movies/TTcut').filter((name) => name.includes('analysis-'))).toHaveLength(2);
    // Asking again sends nothing twice.
    await call('phone.send', { job_id: 'job_1' });
    expect(manager.get('job_1')!.phone!.sends).toHaveLength(1);
    expect(exportCount).toBe(2);
  });

  it('keeps the videos on the computer when asked', async () => {
    const scan = await call('phone.scan');
    const started = await call('phone.import', { scan_id: scan.scan_id, refs: ['v1'] });
    await until(async () => await importStatus(started.import_id) === 'finished', 'import');
    const submitted = await jobs()['jobs.submit']!({ phone_import: started.import_id, send_to_phone: false }) as ReturnType<typeof jobView>;
    expect(submitted.phone).toBeNull();
    await manager.whenIdle();
    expect(jobView(manager.get('job_1')!)).toMatchObject({ status: 'completed', phone: null });
  });

  it('says what the user must do when no phone, or more than one, is ready', async () => {
    adapter.disconnect('phone');
    await expect(call('phone.scan')).rejects.toMatchObject({ code: 'waiting_user', details: { next_action: 'connect_phone' } });
    expect(await call('phone.devices')).toMatchObject({ status: 'waiting', next_action: 'connect_phone' });
    adapter.connect('phone');
    adapter.addDevice('other', { model: 'Pad', stableId: 'serial-2' });
    const error = await call('phone.scan').catch((caught: unknown) => caught) as CliError;
    expect(error).toBeInstanceOf(CliError);
    expect(error.details).toMatchObject({ next_action: 'choose_device' });
    expect((error.details as { devices: unknown[] }).devices).toHaveLength(2);
  });

  it('copies again by itself when the same phone comes back after a disconnect', async () => {
    const scan = await call('phone.scan');
    adapter.setFaults('phone', { disconnectAfterBytes: 4096, afterTransfers: 1 });
    const started = await call('phone.import', { scan_id: scan.scan_id });
    await until(async () => await importStatus(started.import_id) !== 'importing', 'import stops');
    const stopped = await call('phone.status', { import_id: started.import_id });
    expect(stopped).toMatchObject({ status: 'waiting_for_device', ready: 1, next_action: 'connect_phone' });
    adapter.setFaults('phone', {});
    adapter.connect('phone');
    await controller.refresh();
    await until(async () => await importStatus(started.import_id) === 'finished', 'retry');
    expect(await call('phone.status', { import_id: started.import_id })).toMatchObject({ status: 'finished', ready: 2, failed: 0 });
  });
});
