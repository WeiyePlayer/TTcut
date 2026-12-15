import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AndroidTransferApi } from '../src/shared/api';
import type { AndroidConnectionState, AndroidImportJob, AndroidSendJob, AndroidTransferEvent, AndroidVideoSummary } from '../src/shared/android-transfer';
import {
  AndroidTransferProvider,
  PendingPhoneSends,
  PhoneImportDialog,
  PhoneSaveOption,
  PhoneSendStatus,
  phoneSendOutcome,
  useAndroidTransfer,
} from '../src/renderer/AndroidTransfer';
import { messages } from '../src/renderer/i18n';

const copy = messages('zh-CN').android;

const ready: AndroidConnectionState = {
  status: 'ready',
  devices: [{
    deviceId: 'dev1', kind: 'android', displayName: 'Redmi K70', identityTag: 'AB12', trustedIdentity: true,
    storages: [{ storageId: 'st1', label: '内部存储', removable: false, fileSystem: 'unknown', freeBytes: 10 * 1024 ** 3, capacityBytes: null }],
  }],
} as AndroidConnectionState;
const waiting = { status: 'waiting', devices: [] } as unknown as AndroidConnectionState;

const match: AndroidVideoSummary = { objectId: 'o1', name: 'match.mp4', folder: 'DCIM/Camera', size: 2 * 1024 ** 3, capturedAtMs: null, modifiedAtMs: 1_700_000_000_000 };

function fakeApi(state: AndroidConnectionState) {
  const listeners = new Set<(event: AndroidTransferEvent) => void>();
  const api = {
    connect: vi.fn().mockResolvedValue(state),
    release: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(state),
    listFolder: vi.fn().mockResolvedValue({ folder: '', folders: [], videos: [] }),
    recentVideos: vi.fn().mockResolvedValue({ videos: [match], scanned: ['DCIM/Camera'], truncated: false, truncatedFolders: [] }),
    thumbnail: vi.fn().mockResolvedValue(null),
    startImport: vi.fn(),
    cancelImport: vi.fn().mockResolvedValue(undefined),
    retryImport: vi.fn().mockResolvedValue(undefined),
    retryFailedImports: vi.fn().mockResolvedValue(undefined),
    acceptImport: vi.fn().mockResolvedValue([{ path: '/Videos/TTcut/Imports/match.mp4', name: 'match.mp4', size: 1 }]),
    importDestination: vi.fn().mockResolvedValue('/Users/me/Movies/TTcut/Imports'),
    sendJobs: vi.fn().mockResolvedValue([]),
    confirmSend: vi.fn().mockResolvedValue(undefined),
    cancelSend: vi.fn().mockResolvedValue(undefined),
    retrySend: vi.fn().mockResolvedValue(undefined),
    retryFailedSends: vi.fn().mockResolvedValue(undefined),
    retargetSend: vi.fn(),
    sendExportOutputs: vi.fn().mockResolvedValue({ status: 'armed', jobId: null }),
    onEvent: (listener: (event: AndroidTransferEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  } satisfies AndroidTransferApi;
  vi.stubGlobal('ttcut', { platform: 'darwin', android: api });
  const emit = (event: AndroidTransferEvent) => act(() => { for (const listener of listeners) listener(event); });
  return { api, emit };
}

function ExportButton({ taskId }: { taskId: string }) {
  const { sendExport } = useAndroidTransfer();
  return <button type="button" onClick={() => void sendExport(taskId)}>export</button>;
}

function sendJob(overrides: Partial<AndroidSendJob> = {}): AndroidSendJob {
  return {
    jobId: 's1', targetLabel: 'Redmi K70', storageLabel: '内部存储', folder: 'Movies/TTcut', status: 'running', confirmation: null,
    items: [{ itemId: 'x', name: 'all.mp4', size: 1000, status: 'sending', bytesDone: 600, remotePath: null, errorCode: null }],
    ...overrides,
  };
}

const importJob = (overrides: Partial<AndroidImportJob> = {}): AndroidImportJob => ({
  jobId: 'j1', deviceId: 'dev1', directory: '/Videos/TTcut/Imports/x', status: 'running',
  items: [{ itemId: 'i1', objectId: 'o1', name: 'match.mp4', size: 100, status: 'waiting', bytesDone: 0, localPath: null, unsupported: false, errorCode: null }],
  ...overrides,
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.localStorage.clear(); });

describe('phone import dialog', () => {
  it('explains how to connect while no Android phone is ready, and detects again on request', async () => {
    const { api } = fakeApi(waiting);
    render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={() => undefined} /></AndroidTransferProvider>);
    expect(await screen.findByText(copy.waiting)).toBeInTheDocument();
    expect(screen.getByText(copy.step2)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.redetect));
    expect(api.refresh).toHaveBeenCalled();
  });

  it('imports and starts editing in one step, once, and preselects the phone for saving', async () => {
    const { api, emit } = fakeApi(ready);
    api.startImport.mockResolvedValue(importJob());
    const imported = vi.fn();
    function SaveState() {
      const { saveChoice } = useAndroidTransfer();
      return <span data-testid="save">{saveChoice.enabled ? saveChoice.target?.deviceId ?? 'none' : 'off'}</span>;
    }
    const { unmount } = render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={imported} /><SaveState /></AndroidTransferProvider>);
    fireEvent.click(await screen.findByRole('checkbox'));
    expect(screen.getByText('已选 1 个 · 2.00 GB')).toBeInTheDocument();
    expect(await screen.findByText('保存到电脑：/Users/me/Movies/TTcut/Imports')).toBeInTheDocument();
    expect(screen.queryByText('复制到电脑')).toBeNull();
    fireEvent.click(screen.getByText(copy.importAndEdit));
    await waitFor(() => expect(api.startImport).toHaveBeenCalledWith({ deviceId: 'dev1', objectIds: ['o1'] }));
    emit({ type: 'import', job: importJob({ items: [{ ...importJob().items[0]!, status: 'copying', bytesDone: 50 }] }) });
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.queryByText('开始剪辑')).toBeNull();
    const done = importJob({ status: 'finished', items: [{ ...importJob().items[0]!, status: 'ready', bytesDone: 100, localPath: '/Videos/TTcut/Imports/x/match.mp4' }] });
    emit({ type: 'import', job: done });
    await waitFor(() => expect(imported).toHaveBeenCalledWith([expect.objectContaining({ name: 'match.mp4' })], 'dev1'));
    // Repeated and late notices never hand the same import over twice.
    emit({ type: 'import', job: { ...done } });
    emit({ type: 'import', job: { ...done } });
    await act(async () => undefined);
    expect(api.acceptImport).toHaveBeenCalledTimes(1);
    expect(imported).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('save')).toHaveTextContent('dev1');
    unmount();
    expect(api.release).toHaveBeenCalled();
  });

  it('does not start a second time when the dialog is opened again for the same import', async () => {
    const { api, emit } = fakeApi(ready);
    api.startImport.mockResolvedValue(importJob());
    const imported = vi.fn();
    function Host({ show }: { show: boolean }) {
      return show ? <PhoneImportDialog copy={copy} onClose={() => undefined} onImported={imported} /> : null;
    }
    const { rerender } = render(<AndroidTransferProvider enabled><Host show /></AndroidTransferProvider>);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByText(copy.importAndEdit));
    await waitFor(() => expect(api.startImport).toHaveBeenCalled());
    const done = importJob({ status: 'finished', items: [{ ...importJob().items[0]!, status: 'ready', bytesDone: 100, localPath: '/x/match.mp4' }] });
    emit({ type: 'import', job: done });
    await waitFor(() => expect(imported).toHaveBeenCalledTimes(1));
    rerender(<AndroidTransferProvider enabled><Host show={false} /></AndroidTransferProvider>);
    rerender(<AndroidTransferProvider enabled><Host show /></AndroidTransferProvider>);
    emit({ type: 'import', job: { ...done } });
    await act(async () => undefined);
    expect(imported).toHaveBeenCalledTimes(1);
  });

  it('keeps a partial import for the user: retry the failed ones or continue with the imported', async () => {
    const { api, emit } = fakeApi(ready);
    const second = { ...match, objectId: 'o2', name: 'drill.mp4' };
    api.recentVideos.mockResolvedValue({ videos: [match, second], scanned: ['DCIM/Camera'], truncated: false, truncatedFolders: [] });
    const items = [
      { itemId: 'i1', objectId: 'o1', name: 'match.mp4', size: 100, status: 'waiting' as const, bytesDone: 0, localPath: null, unsupported: false, errorCode: null },
      { itemId: 'i2', objectId: 'o2', name: 'drill.mp4', size: 100, status: 'waiting' as const, bytesDone: 0, localPath: null, unsupported: false, errorCode: null },
    ];
    api.startImport.mockResolvedValue(importJob({ items }));
    const imported = vi.fn();
    render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={imported} /></AndroidTransferProvider>);
    const boxes = await screen.findAllByRole('checkbox');
    boxes.forEach((box) => fireEvent.click(box));
    fireEvent.click(screen.getByText(copy.importAndEdit));
    await waitFor(() => expect(api.startImport).toHaveBeenCalled());
    emit({ type: 'import', job: importJob({ status: 'finished', items: [
      { ...items[0]!, status: 'ready', localPath: '/x/match.mp4' },
      { ...items[1]!, status: 'failed', errorCode: 'ANDROID_DEVICE_DISCONNECTED' },
    ] }) });
    expect(await screen.findByText('以下视频未导入：drill.mp4')).toBeInTheDocument();
    expect(imported).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(copy.retryFailed));
    expect(api.retryFailedImports).toHaveBeenCalledWith('j1');
    fireEvent.click(screen.getByText('仅处理已导入的 1 个'));
    await waitFor(() => expect(imported).toHaveBeenCalledTimes(1));
  });

  it('starts nothing after a cancelled import', async () => {
    const { api, emit } = fakeApi(ready);
    api.startImport.mockResolvedValue(importJob());
    const imported = vi.fn();
    render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={imported} /></AndroidTransferProvider>);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByText(copy.importAndEdit));
    fireEvent.click(await screen.findByText(copy.cancelCopy));
    expect(api.cancelImport).toHaveBeenCalledWith('j1');
    emit({ type: 'import', job: importJob({ status: 'cancelled', items: [{ ...importJob().items[0]!, status: 'cancelled' }] }) });
    expect(await screen.findByText(copy.importCancelled)).toBeInTheDocument();
    expect(api.acceptImport).not.toHaveBeenCalled();
    expect(imported).not.toHaveBeenCalled();
  });

  it('lets the user retry handing over the copies without copying again', async () => {
    const { api, emit } = fakeApi(ready);
    api.startImport.mockResolvedValue(importJob());
    api.acceptImport.mockRejectedValueOnce(new Error('VIDEO_UNREADABLE'));
    const imported = vi.fn();
    render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={imported} /></AndroidTransferProvider>);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByText(copy.importAndEdit));
    await waitFor(() => expect(api.startImport).toHaveBeenCalled());
    emit({ type: 'import', job: importJob({ status: 'finished', items: [{ ...importJob().items[0]!, status: 'ready', localPath: '/x/match.mp4' }] }) });
    expect(await screen.findByText(copy.acceptFailed)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.retry));
    await waitFor(() => expect(imported).toHaveBeenCalledTimes(1));
    expect(api.startImport).toHaveBeenCalledTimes(1);
    expect(api.retryFailedImports).not.toHaveBeenCalled();
  });

  it('switches between list and covers without listing again, keeping the selection and remembering the view', async () => {
    const { api } = fakeApi(ready);
    api.thumbnail.mockResolvedValue({ mime: 'image/png', data: 'AAAA' });
    const { unmount } = render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={() => undefined} /></AndroidTransferProvider>);
    fireEvent.click(await screen.findByRole('checkbox'));
    expect(api.recentVideos).toHaveBeenCalledTimes(1);
    expect(api.thumbnail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: copy.coverView }));
    expect(screen.getByRole('checkbox')).toBeChecked();
    await waitFor(() => expect(api.thumbnail).toHaveBeenCalledWith({ deviceId: 'dev1', objectId: 'o1' }));
    await waitFor(() => expect(document.querySelector('.phone-cover-image img')).toHaveAttribute('src', 'data:image/png;base64,AAAA'));
    fireEvent.click(screen.getByRole('button', { name: copy.listView }));
    fireEvent.click(screen.getByRole('button', { name: copy.coverView }));
    expect(api.recentVideos).toHaveBeenCalledTimes(1);
    expect(api.listFolder).not.toHaveBeenCalled();
    expect(api.connect).toHaveBeenCalledTimes(1);
    expect(api.thumbnail).toHaveBeenCalledTimes(1);
    unmount();
    render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={() => undefined} /></AndroidTransferProvider>);
    expect(await screen.findByRole('button', { name: copy.coverView })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows each scanned folder as it arrives and never reorders files already shown', async () => {
    const { api, emit } = fakeApi(ready);
    let finish: (value: unknown) => void = () => undefined;
    api.recentVideos.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={() => undefined} /></AndroidTransferProvider>);
    await waitFor(() => expect(api.recentVideos).toHaveBeenCalled());
    const scanId = api.recentVideos.mock.calls[0]![0].scanId as string;
    const newer = { ...match, objectId: 'o9', name: 'newer.mp4', folder: 'Movies', modifiedAtMs: 1_800_000_000_000 };
    emit({ type: 'recent-batch', scanId, videos: [match] });
    expect(await screen.findByText('match.mp4')).toBeInTheDocument();
    emit({ type: 'recent-batch', scanId: 'scan_other', videos: [{ ...match, objectId: 'zz', name: 'stale.mp4' }] });
    emit({ type: 'recent-batch', scanId, videos: [newer] });
    const names = () => [...document.querySelectorAll('.phone-video .phone-name')].map((element) => element.textContent);
    expect(names()).toEqual(['match.mp4', 'newer.mp4']);
    await act(async () => finish({ videos: [match, newer], scanned: ['DCIM/Camera', 'Movies'], truncated: true, truncatedFolders: [{ folderId: 'f1', path: 'DCIM/Camera' }] }));
    expect(names()).toEqual(['match.mp4', 'newer.mp4']);
    fireEvent.click(await screen.findByText(`${copy.browseFolder} · DCIM/Camera`));
    await waitFor(() => expect(api.listFolder).toHaveBeenCalledWith({ deviceId: 'dev1', storageId: 'st1', folderId: 'f1' }));
  });
});

describe('phone save outcome', () => {
  it('waits only while the export or its transfer is under way', () => {
    expect(phoneSendOutcome(undefined, null).kind).toBe('none');
    expect(phoneSendOutcome({ status: 'armed', jobId: null, errorCode: null, targetLabel: 'K70' }, null).kind).toBe('waiting');
    expect(phoneSendOutcome({ status: 'queued', jobId: 's1', errorCode: null, targetLabel: 'K70' }, sendJob()).kind).toBe('sending');
    expect(phoneSendOutcome({ status: 'queued', jobId: 's1', errorCode: null, targetLabel: 'K70' }, sendJob({ status: 'waiting_for_device' })).kind).toBe('needs_phone');
    expect(phoneSendOutcome({ status: 'awaiting_choice', jobId: null, errorCode: null, targetLabel: null }, null).kind).toBe('needs_phone');
    expect(phoneSendOutcome({ status: 'queued', jobId: 's1', errorCode: null, targetLabel: 'K70' }, sendJob({ status: 'finished', items: [{ ...sendJob().items[0]!, status: 'saved' }] })).kind).toBe('saved');
    expect(phoneSendOutcome({ status: 'queued', jobId: 's1', errorCode: null, targetLabel: 'K70' }, sendJob({ status: 'finished', items: [{ ...sendJob().items[0]!, status: 'failed', errorCode: 'ANDROID_STORAGE_FULL' }] })).kind).toBe('incomplete');
    expect(phoneSendOutcome({ status: 'nothing_to_send', jobId: null, errorCode: null, targetLabel: 'K70' }, null).kind).toBe('nothing');
  });
});

describe('saving exports to the phone', () => {
  it('sends to the only connected phone once the option is on, and does nothing while it is off', async () => {
    const { api } = fakeApi(ready);
    render(<AndroidTransferProvider enabled><PhoneSaveOption copy={copy} /><ExportButton taskId="t1" /></AndroidTransferProvider>);
    fireEvent.click(screen.getByText('export'));
    expect(api.sendExportOutputs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('dev1'));
    fireEvent.click(screen.getByText('export'));
    await waitFor(() => expect(api.sendExportOutputs).toHaveBeenCalledWith('t1', { deviceId: 'dev1', storageId: 'st1' }));
  });

  it('keeps the phone connected after the option leaves the page, so the export can still be sent', async () => {
    const { api } = fakeApi(ready);
    function Page({ showOption }: { showOption: boolean }) {
      return <>{showOption && <PhoneSaveOption copy={copy} />}<ExportButton taskId="t3" /></>;
    }
    const { rerender } = render(<AndroidTransferProvider enabled><Page showOption /></AndroidTransferProvider>);
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('dev1'));
    rerender(<AndroidTransferProvider enabled><Page showOption={false} /></AndroidTransferProvider>);
    expect(api.release).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('export'));
    await waitFor(() => expect(api.sendExportOutputs).toHaveBeenCalledWith('t3', { deviceId: 'dev1', storageId: 'st1' }));
  });

  it('asks in the page for a phone when the chosen one is gone, and can keep the output on the computer only', async () => {
    const { api } = fakeApi(ready);
    api.sendExportOutputs.mockRejectedValue(new Error('ANDROID_DEVICE_NOT_FOUND'));
    render(<AndroidTransferProvider enabled><PhoneSaveOption copy={copy} /><ExportButton taskId="t4" /><PhoneSendStatus taskId="t4" copy={copy} /></AndroidTransferProvider>);
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('dev1'));
    fireEvent.click(screen.getByText('export'));
    expect(await screen.findByText(copy.phonePending)).toBeInTheDocument();
    expect(screen.getByText(copy.reconnect)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.keepComputerOnly));
    expect(screen.queryByText(copy.phonePending)).toBeNull();
  });

  it('shows transfer progress in place and stops only the phone transfer', async () => {
    const { api, emit } = fakeApi(ready);
    api.sendExportOutputs.mockResolvedValue({ status: 'queued', jobId: 's1' });
    render(<AndroidTransferProvider enabled><PhoneSaveOption copy={copy} /><ExportButton taskId="t5" /><PhoneSendStatus taskId="t5" copy={copy} /></AndroidTransferProvider>);
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('dev1'));
    fireEvent.click(screen.getByText('export'));
    emit({ type: 'send', job: sendJob() });
    expect(await screen.findByText('正在保存到 Redmi K70')).toBeInTheDocument();
    expect(screen.getByText('92%')).toBeInTheDocument();
    expect(screen.getByText('电脑已导出 · 已传 600 B / 1000 B')).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.stopSend));
    expect(api.cancelSend).toHaveBeenCalledWith('s1');
  });

  it('retries only failed items, and resends unconfirmed ones only after the user checked', async () => {
    const { api, emit } = fakeApi(ready);
    api.sendExportOutputs.mockResolvedValue({ status: 'queued', jobId: 's1' });
    render(<AndroidTransferProvider enabled><PhoneSaveOption copy={copy} /><ExportButton taskId="t6" /><PhoneSendStatus taskId="t6" copy={copy} /></AndroidTransferProvider>);
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('dev1'));
    fireEvent.click(screen.getByText('export'));
    await waitFor(() => expect(api.sendExportOutputs).toHaveBeenCalled());
    const base = sendJob().items[0]!;
    emit({ type: 'send', job: sendJob({ status: 'finished', items: [
      { ...base, itemId: 'a', status: 'saved', remotePath: 'Movies/TTcut/a.mp4' },
      { ...base, itemId: 'b', status: 'failed', errorCode: 'ANDROID_STORAGE_FULL' },
      { ...base, itemId: 'c', status: 'needs_check', errorCode: 'ANDROID_WRITE_UNCONFIRMED' },
    ] }) });
    expect(await screen.findByText('电脑已导出，手机已保存 1/3')).toBeInTheDocument();
    expect(screen.getByText(copy.storageFull)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.retryFailed));
    expect(api.retryFailedSends).toHaveBeenLastCalledWith('s1', false);
    fireEvent.click(screen.getByText(copy.checkedResend));
    expect(api.retryFailedSends).toHaveBeenLastCalledWith('s1', true);
  });

  it('holds a recovered output for confirmation before sending', async () => {
    const { api, emit } = fakeApi(ready);
    api.sendExportOutputs.mockResolvedValue({ status: 'queued', jobId: 's1' });
    render(<AndroidTransferProvider enabled><PhoneSaveOption copy={copy} /><ExportButton taskId="t7" /><PhoneSendStatus taskId="t7" copy={copy} /></AndroidTransferProvider>);
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('dev1'));
    fireEvent.click(screen.getByText('export'));
    await waitFor(() => expect(api.sendExportOutputs).toHaveBeenCalled());
    emit({ type: 'send', job: sendJob({ status: 'awaiting_confirmation', confirmation: 'warning' }) });
    expect(await screen.findByText(copy.warningPreviewFirst)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.confirmSend));
    expect(api.confirmSend).toHaveBeenCalledWith('s1', true);
  });
});

describe('pending phone saves on the home page', () => {
  it('appears only with unfinished saves and expands in place; restored saves need confirmation', async () => {
    const { api, emit } = fakeApi(ready);
    api.retargetSend.mockResolvedValue(sendJob({ jobId: 's3', status: 'queued' }));
    const { container } = render(<AndroidTransferProvider enabled><PendingPhoneSends copy={copy} /></AndroidTransferProvider>);
    expect(container).toBeEmptyDOMElement();
    const restored = sendJob({ jobId: 's2', status: 'awaiting_confirmation', confirmation: 'resume', items: [sendJob().items[0]!, { ...sendJob().items[0]!, itemId: 'y' }] });
    emit({ type: 'send', job: restored });
    fireEvent.click(screen.getByRole('button', { name: /有 2 项待保存到手机/ }));
    const row = within(screen.getByRole('list'));
    expect(api.confirmSend).not.toHaveBeenCalled();
    fireEvent.click(row.getByText(copy.resume));
    expect(api.confirmSend).toHaveBeenCalledWith('s2', false);
    fireEvent.click(row.getByText(copy.changePhone));
    const confirm = await screen.findByText(copy.confirm);
    await waitFor(() => expect(confirm).not.toBeDisabled());
    fireEvent.click(confirm);
    await waitFor(() => expect(api.retargetSend).toHaveBeenCalledWith('s2', { deviceId: 'dev1', storageId: 'st1' }));
    emit({ type: 'send', job: { ...restored, status: 'cancelled' } });
    emit({ type: 'send', job: sendJob({ jobId: 's3', status: 'finished', items: [{ ...sendJob().items[0]!, status: 'saved' }] }) });
    expect(container).toBeEmptyDOMElement();
  });
});
