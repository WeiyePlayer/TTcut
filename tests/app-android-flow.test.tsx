import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/renderer/App';
import { AndroidTransferProvider } from '../src/renderer/AndroidTransfer';
import { CUSTOM_GUIDE_STORAGE_KEY } from '../src/renderer/custom-guide-preference';
import type { AndroidTransferApi, AppEvent, BootstrapData, SelectedVideo, TTcutApi } from '../src/shared/api';
import type { AndroidConnectionState, AndroidImportJob, AndroidSendJob, AndroidTransferEvent } from '../src/shared/android-transfer';
import type { VideoMetadata } from '../src/shared/contracts';

const bootstrap: BootstrapData = {
  version: '1.3.12',
  settings: { language: 'zh-CN', calibration_method: 'automatic', pre_roll_seconds: 2.5, post_roll_seconds: 1, normalize_variable_frame_rate: false },
  components: {
    analysis: { available: true, version: 'x', path: '/a', acceleration: 'cpu', detail: null },
    media: { available: true, version: 'x', path: '/m', active_encoder: 'libx264', x264_available: true, detail: null },
  },
  platformCompatibility: { status: 'supported', reason: 'supported', platform: 'darwin', architecture: 'arm64', build_number: null, installation_type: null },
  logsPath: '/logs',
} as unknown as BootstrapData;

const ready = {
  status: 'ready',
  devices: [{
    deviceId: 'dev1', kind: 'android', displayName: 'Redmi K70', identityTag: 'AB12', trustedIdentity: true,
    storages: [{ storageId: 'st1', label: '内部存储', removable: false, fileSystem: 'unknown', freeBytes: 10 * 1024 ** 3, capacityBytes: null }],
  }],
} as AndroidConnectionState;

const imported: SelectedVideo = { path: '/Users/me/Movies/TTcut/Imports/2026-12-15-a82f/test1.mp4', name: 'test1.mp4', size: 100, mediaUrl: 'ttcut-media://test1' };
const calibration = {
  video_width: 1280, video_height: 720,
  points: { top_left: [300, 200], top_right: [900, 200], bottom_right: [1000, 600], bottom_left: [200, 600] },
} as never;

function metadata(path: string): VideoMetadata {
  return { path, duration_seconds: 30, width: 1280, height: 720, fps: 30, variable_frame_rate: false, video_codec: 'h264', audio_codec: 'aac', container: 'mp4' };
}

let taskListener: ((event: AppEvent) => void) | null = null;
let androidListeners: Set<(event: AndroidTransferEvent) => void>;
let android: Record<string, ReturnType<typeof vi.fn>>;

function emitAndroid(event: AndroidTransferEvent) {
  act(() => { for (const listener of androidListeners) listener(event); });
}

function renderApp() {
  return render(<AndroidTransferProvider enabled><App /></AndroidTransferProvider>);
}

function sendJob(overrides: Partial<AndroidSendJob> = {}): AndroidSendJob {
  return {
    jobId: 's1', targetLabel: 'Redmi K70', storageLabel: '内部存储', folder: 'Movies/TTcut', status: 'running', confirmation: null,
    items: [{ itemId: 'x', name: 'test1_TTcut_all.mp4', size: 1000, status: 'sending', bytesDone: 600, remotePath: null, errorCode: null }],
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem(CUSTOM_GUIDE_STORAGE_KEY, '1');
  taskListener = null;
  androidListeners = new Set();
  android = {
    connect: vi.fn().mockResolvedValue(ready),
    release: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(ready),
    listFolder: vi.fn().mockResolvedValue({ folder: '', folders: [], videos: [] }),
    recentVideos: vi.fn().mockResolvedValue({
      videos: [{ objectId: 'o1', name: 'test1.mp4', folder: 'DCIM/Camera', size: 100, capturedAtMs: null, modifiedAtMs: 1 }],
      scanned: ['DCIM/Camera'], truncated: false, truncatedFolders: [],
    }),
    thumbnail: vi.fn().mockResolvedValue(null),
    startImport: vi.fn(),
    cancelImport: vi.fn().mockResolvedValue(undefined),
    retryImport: vi.fn().mockResolvedValue(undefined),
    retryFailedImports: vi.fn().mockResolvedValue(undefined),
    acceptImport: vi.fn().mockResolvedValue([imported]),
    importDestination: vi.fn().mockResolvedValue('/Users/me/Movies/TTcut/Imports'),
    sendJobs: vi.fn().mockResolvedValue([]),
    confirmSend: vi.fn().mockResolvedValue(undefined),
    cancelSend: vi.fn().mockResolvedValue(undefined),
    retrySend: vi.fn().mockResolvedValue(undefined),
    retryFailedSends: vi.fn().mockResolvedValue(undefined),
    retargetSend: vi.fn(),
    sendExportOutputs: vi.fn().mockResolvedValue({ status: 'armed', jobId: null }),
  };
  const androidApi = {
    ...android,
    onEvent: (listener: (event: AndroidTransferEvent) => void) => { androidListeners.add(listener); return () => androidListeners.delete(listener); },
  } as unknown as AndroidTransferApi;
  const api = {
    platform: 'darwin',
    android: androidApi,
    bootstrap: vi.fn().mockResolvedValue(bootstrap),
    onTaskEvent: vi.fn((listener: (event: AppEvent) => void) => { taskListener = listener; return () => { taskListener = null; }; }),
    onCloseRequested: vi.fn(() => () => undefined),
    onUpdateState: vi.fn(() => () => undefined),
    getUpdateState: vi.fn().mockResolvedValue({ status: 'idle', version: null, message: null }),
    selectVideos: vi.fn().mockResolvedValue([]),
    pathForDroppedFile: vi.fn((file: File) => `/drop/${file.name}`),
    acceptDroppedVideo: vi.fn((path: string) => Promise.resolve({ path, name: path.split('/').at(-1), size: 1, mediaUrl: 'ttcut-media://drop' })),
    probeVideo: vi.fn((path: string) => Promise.resolve(metadata(path))),
    startAnalysis: vi.fn().mockResolvedValue('analysis-task-1'),
    startExport: vi.fn().mockResolvedValue('11111111-2222-4333-8444-555555555555'),
    cancelTask: vi.fn().mockResolvedValue(undefined),
    listHistory: vi.fn().mockResolvedValue([]),
    saveCustomEditorDraft: vi.fn().mockResolvedValue(undefined),
    saveSettings: vi.fn((settings) => Promise.resolve(settings)),
    revealOutput: vi.fn().mockResolvedValue(undefined),
    revealSource: vi.fn().mockResolvedValue(undefined),
    copyText: vi.fn().mockResolvedValue(undefined),
    revealLogs: vi.fn().mockResolvedValue(undefined),
  } as unknown as TTcutApi;
  Object.defineProperty(window, 'ttcut', { configurable: true, value: api });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function importOneVideo() {
  const job: AndroidImportJob = {
    jobId: 'j1', deviceId: 'dev1', directory: '/Users/me/Movies/TTcut/Imports/2026-12-15-a82f', status: 'running',
    items: [{ itemId: 'i1', objectId: 'o1', name: 'test1.mp4', size: 100, status: 'waiting', bytesDone: 0, localPath: null, unsupported: false, errorCode: null }],
  };
  android.startImport!.mockResolvedValue(job);
  fireEvent.click(await screen.findByRole('button', { name: '从手机导入' }));
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: '导入并剪辑' }));
  await waitFor(() => expect(android.startImport).toHaveBeenCalled());
  emitAndroid({ type: 'import', job: { ...job, status: 'finished', items: [{ ...job.items[0]!, status: 'ready', bytesDone: 100, localPath: imported.path }] } });
}

async function analyse() {
  await waitFor(() => expect(window.ttcut.startAnalysis).toHaveBeenCalled());
  await screen.findByText('正在分析视频');
  act(() => taskListener?.({
    type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111', calibration,
    data: {
      schema_version: 2,
      video: { ...metadata(imported.path), path: '/cache/cfr/test1-cfr.mp4' },
      rallies: [{ id: 'rally_001', index: 1, start_time_seconds: 1, end_time_seconds: 4 }],
      rally_recognition: { method: 'continuous_visibility', start_visible_seconds: 0.2, end_invisible_seconds: 0.5 },
      calibration,
    },
  } as AppEvent));
  fireEvent.click(await screen.findByRole('button', { name: '导出视频' }));
  await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalled());
}

const TASK = '11111111-2222-4333-8444-555555555555';
const exportResult = (): AppEvent => ({
  type: 'export-result', taskId: TASK,
  data: {
    taskId: TASK, analysisId: '11111111-1111-4111-8111-111111111111',
    outputPath: '/Users/me/Movies/TTcut/Imports/2026-12-15-a82f/test1_TTcut_all.mp4', outputName: 'test1_TTcut_all.mp4',
    mediaUrl: 'ttcut-media://out', timing: { targetSeconds: 3, actualSeconds: 3, driftSeconds: 0, allowedDriftSeconds: 0.1, segmentCount: 1 },
  },
} as AppEvent);

describe('home drop zone with the phone entry', () => {
  it('opens exactly one picker per button and keeps drops over the phone button local', async () => {
    renderApp();
    const phone = await screen.findByRole('button', { name: '从手机导入' });
    expect(phone.closest('.drop-zone')).not.toBeNull();
    fireEvent.click(phone);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(window.ttcut.selectVideos).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    fireEvent.click(document.querySelector('.drop-zone')!);
    expect(window.ttcut.selectVideos).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole('button', { name: '选择或将文件拖到这里' }));
    expect(window.ttcut.selectVideos).toHaveBeenCalledTimes(2);
    await screen.findByRole('button', { name: '选择或将文件拖到这里' });

    const file = new File(['x'], '拖放.mp4', { type: 'video/mp4' });
    fireEvent.drop(phone, { dataTransfer: { files: [file] } });
    await waitFor(() => expect(window.ttcut.acceptDroppedVideo).toHaveBeenCalledWith('/drop/拖放.mp4'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('importing from the phone', () => {
  it('starts automatic calibration and analysis for one imported video without another click', async () => {
    renderApp();
    await importOneVideo();
    await waitFor(() => expect(window.ttcut.startAnalysis).toHaveBeenCalledTimes(1));
    expect(window.ttcut.startAnalysis).toHaveBeenCalledWith(expect.objectContaining({ videoPath: imported.path, calibrationChoice: { method: 'automatic' } }));
    expect(window.ttcut.probeVideo).toHaveBeenCalledWith(imported.path);
    expect(screen.queryByRole('button', { name: '开始分析' })).toBeNull();
  });

  it('keeps the calibration page for manual calibration', async () => {
    vi.mocked(window.ttcut.bootstrap).mockResolvedValue({ ...bootstrap, settings: { ...bootstrap.settings, calibration_method: 'manual' } });
    renderApp();
    await importOneVideo();
    expect(await screen.findByRole('heading', { name: '标定球桌' })).toBeVisible();
    expect(window.ttcut.startAnalysis).not.toHaveBeenCalled();
  });
});

describe('export and save to phone on one progress bar', () => {
  it('scales the export to 80 %, continues with the transfer, and opens the output page once the phone confirmed it', async () => {
    renderApp();
    await importOneVideo();
    await analyse();
    await waitFor(() => expect(android.sendExportOutputs).toHaveBeenCalledWith(TASK, { deviceId: 'dev1', storageId: 'st1' }));
    act(() => taskListener?.({ type: 'progress', data: { taskId: TASK, percent: 50, stage: 'cutting' } } as AppEvent));
    expect(screen.getByText('40%')).toBeInTheDocument();
    emitAndroid({ type: 'export-send', taskId: TASK, status: 'queued', jobId: 's1', errorCode: null });
    act(() => taskListener?.(exportResult()));
    // No completion page between the two stages, and no floating card.
    expect(screen.queryByRole('heading', { name: '成功导出' })).toBeNull();
    emitAndroid({ type: 'send', job: sendJob() });
    expect(screen.getByText('正在保存到 Redmi K70')).toBeInTheDocument();
    expect(screen.getAllByText('92%').length).toBeGreaterThan(0);
    expect(document.querySelector('.phone-tray')).toBeNull();
    emitAndroid({ type: 'send', job: sendJob({ status: 'finished', items: [{ ...sendJob().items[0]!, status: 'saved', bytesDone: 1000, remotePath: 'Movies/TTcut/test1_TTcut_all.mp4' }] }) });
    expect(await screen.findByRole('heading', { name: '成功导出' })).toBeVisible();
    // Output locations: computer output, phone copy and the original (never the CFR cache).
    expect(screen.getByLabelText('/Users/me/Movies/TTcut/Imports/2026-12-15-a82f/test1_TTcut_all.mp4')).toBeInTheDocument();
    expect(screen.getByLabelText('Redmi K70 / 内部存储 / Movies/TTcut/test1_TTcut_all.mp4')).toBeInTheDocument();
    expect(screen.getByLabelText(imported.path)).toBeInTheDocument();
    expect(screen.queryByLabelText('/cache/cfr/test1-cfr.mp4')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: '定位' }).at(-1)!);
    expect(window.ttcut.revealSource).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
    fireEvent.click(screen.getAllByRole('button', { name: '复制路径' })[1]!);
    expect(window.ttcut.copyText).toHaveBeenCalledWith('Redmi K70 / 内部存储 / Movies/TTcut/test1_TTcut_all.mp4');
  });

  it('opens a playable output page when the phone is gone, with reconnect and keep-on-computer', async () => {
    renderApp();
    await importOneVideo();
    await analyse();
    await waitFor(() => expect(android.sendExportOutputs).toHaveBeenCalled());
    emitAndroid({ type: 'export-send', taskId: TASK, status: 'queued', jobId: 's1', errorCode: null });
    act(() => taskListener?.(exportResult()));
    emitAndroid({ type: 'send', job: sendJob({ status: 'waiting_for_device' }) });
    expect(await screen.findByRole('heading', { name: '成功导出' })).toBeVisible();
    expect(screen.getByText('电脑已导出，手机待连接')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新连接' })).toBeInTheDocument();
    expect(screen.getByText('待保存')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '仅保留电脑成片' }));
    expect(android.cancelSend).toHaveBeenCalledWith('s1');
  });

  it('lets the user view the output early, with the transfer moving into the output page', async () => {
    renderApp();
    await importOneVideo();
    await analyse();
    emitAndroid({ type: 'export-send', taskId: TASK, status: 'queued', jobId: 's1', errorCode: null });
    act(() => taskListener?.(exportResult()));
    emitAndroid({ type: 'send', job: sendJob() });
    fireEvent.click(screen.getByRole('button', { name: '查看成片' }));
    expect(await screen.findByRole('heading', { name: '成功导出' })).toBeVisible();
    expect(screen.getAllByText('正在保存到 Redmi K70')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '取消回传' }));
    expect(android.cancelSend).toHaveBeenCalledWith('s1');
  });

  it('keeps the usual progress when saving to the phone is off', async () => {
    vi.mocked(window.ttcut.selectVideos).mockResolvedValue([imported]);
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: '选择或将文件拖到这里' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始分析' }));
    await analyse();
    act(() => taskListener?.({ type: 'progress', data: { taskId: TASK, percent: 50, stage: 'cutting' } } as AppEvent));
    expect(screen.getByText('50%')).toBeInTheDocument();
    act(() => taskListener?.(exportResult()));
    expect(await screen.findByRole('heading', { name: '成功导出' })).toBeVisible();
    expect(android.sendExportOutputs).not.toHaveBeenCalled();
    expect(screen.queryByText('手机成片')).toBeNull();
  });
});
