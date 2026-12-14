import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AndroidTransferApi } from '../src/shared/api';
import type { AndroidConnectionState, AndroidImportJob, AndroidSendJob, AndroidTransferEvent } from '../src/shared/android-transfer';
import { AndroidTransferProvider, PhoneImportDialog, PhoneSaveOption, PhoneSendTray, useAndroidTransfer } from '../src/renderer/AndroidTransfer';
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

function fakeApi(state: AndroidConnectionState) {
  const listeners = new Set<(event: AndroidTransferEvent) => void>();
  const api = {
    connect: vi.fn().mockResolvedValue(state),
    release: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(state),
    listFolder: vi.fn().mockResolvedValue({ folder: '', folders: [], videos: [] }),
    recentVideos: vi.fn().mockResolvedValue({
      videos: [{ objectId: 'o1', name: 'match.mp4', folder: 'DCIM/Camera', size: 2 * 1024 ** 3, capturedAtMs: null, modifiedAtMs: 1_700_000_000_000 }],
      scanned: ['DCIM/Camera'], truncated: false,
    }),
    startImport: vi.fn(),
    cancelImport: vi.fn().mockResolvedValue(undefined),
    retryImport: vi.fn().mockResolvedValue(undefined),
    acceptImport: vi.fn().mockResolvedValue([{ path: '/Videos/TTcut/Imports/match.mp4', name: 'match.mp4', size: 1 }]),
    sendJobs: vi.fn().mockResolvedValue([]),
    confirmSend: vi.fn().mockResolvedValue(undefined),
    cancelSend: vi.fn().mockResolvedValue(undefined),
    retrySend: vi.fn().mockResolvedValue(undefined),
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

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('phone import dialog', () => {
  it('explains how to connect while no Android phone is ready, and detects again on request', async () => {
    const { api } = fakeApi(waiting);
    render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={() => undefined} /></AndroidTransferProvider>);
    expect(await screen.findByText(copy.waiting)).toBeInTheDocument();
    expect(screen.getByText(copy.step2)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.redetect));
    expect(api.refresh).toHaveBeenCalled();
  });

  it('copies the chosen videos, then hands the local copies to editing and preselects the phone for saving', async () => {
    const { api, emit } = fakeApi(ready);
    const job: AndroidImportJob = {
      jobId: 'j1', deviceId: 'dev1', directory: '/Videos/TTcut/Imports/x', status: 'running',
      items: [{ itemId: 'i1', objectId: 'o1', name: 'match.mp4', size: 100, status: 'waiting', bytesDone: 0, localPath: null, unsupported: false, errorCode: null }],
    };
    api.startImport.mockResolvedValue(job);
    const imported = vi.fn();
    function SaveState() {
      const { saveChoice } = useAndroidTransfer();
      return <span data-testid="save">{saveChoice.enabled ? saveChoice.target?.deviceId ?? 'none' : 'off'}</span>;
    }
    const { unmount } = render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={() => undefined} onImported={imported} /><SaveState /></AndroidTransferProvider>);
    fireEvent.click(await screen.findByRole('checkbox'));
    expect(screen.getByText('已选 1 个 · 2.00 GB')).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.copyToComputer));
    await waitFor(() => expect(api.startImport).toHaveBeenCalledWith({ deviceId: 'dev1', objectIds: ['o1'] }));
    emit({ type: 'import', job: { ...job, items: [{ ...job.items[0]!, status: 'copying', bytesDone: 50 }] } });
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.queryByText(copy.startEditing)).toBeNull();
    emit({ type: 'import', job: { ...job, status: 'finished', items: [{ ...job.items[0]!, status: 'ready', bytesDone: 100, localPath: '/Videos/TTcut/Imports/x/match.mp4' }] } });
    expect(screen.getByText(copy.importDone)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.startEditing));
    await waitFor(() => expect(imported).toHaveBeenCalledWith([expect.objectContaining({ name: 'match.mp4' })], 'dev1'));
    expect(screen.getByTestId('save')).toHaveTextContent('dev1');
    unmount();
    expect(api.release).toHaveBeenCalled();
  });

  it('cancels a running copy when the dialog closes', async () => {
    const { api } = fakeApi(ready);
    api.startImport.mockResolvedValue({ jobId: 'j1', deviceId: 'dev1', directory: '/d', status: 'running', items: [] });
    const closed = vi.fn();
    render(<AndroidTransferProvider enabled><PhoneImportDialog copy={copy} onClose={closed} onImported={() => undefined} /></AndroidTransferProvider>);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByText(copy.copyToComputer));
    fireEvent.click(await screen.findByText(copy.cancelCopy));
    expect(api.cancelImport).toHaveBeenCalledWith('j1');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(closed).toHaveBeenCalled();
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

  it('asks for a phone again when the chosen one is gone at send time', async () => {
    const { api } = fakeApi(ready);
    api.sendExportOutputs.mockRejectedValue(new Error('ANDROID_DEVICE_NOT_FOUND'));
    render(<AndroidTransferProvider enabled><PhoneSaveOption copy={copy} /><ExportButton taskId="t4" /><PhoneSendTray copy={copy} /></AndroidTransferProvider>);
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('dev1'));
    fireEvent.click(screen.getByText('export'));
    expect(await screen.findByText(copy.waitingChoice)).toBeInTheDocument();
  });

  it('asks for a phone after the export when none was connected', async () => {
    const { api } = fakeApi(waiting);
    render(<AndroidTransferProvider enabled><PhoneSaveOption copy={copy} /><ExportButton taskId="t2" /><PhoneSendTray copy={copy} /></AndroidTransferProvider>);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(await screen.findByText(copy.choosePhoneLater)).toBeInTheDocument();
    fireEvent.click(screen.getByText('export'));
    expect(await screen.findByText(copy.waitingChoice)).toBeInTheDocument();
    expect(api.sendExportOutputs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(copy.dismiss));
    expect(screen.queryByText(copy.waitingChoice)).toBeNull();
  });

  it('holds a recovered output for confirmation and shows the gallery hint once saved', async () => {
    const { api, emit } = fakeApi(ready);
    render(<AndroidTransferProvider enabled><PhoneSendTray copy={copy} /></AndroidTransferProvider>);
    const job: AndroidSendJob = {
      jobId: 's1', targetLabel: 'Redmi K70', folder: 'Movies/TTcut', status: 'awaiting_confirmation', confirmation: 'warning',
      items: [{ itemId: 'x', name: 'all.mp4', size: 10, status: 'waiting', bytesDone: 0, remotePath: null, errorCode: null }],
    } as AndroidSendJob;
    emit({ type: 'send', job });
    expect(screen.getByText(copy.warningConfirm)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.confirmSend));
    expect(api.confirmSend).toHaveBeenCalledWith('s1', true);
    emit({ type: 'send', job: { ...job, status: 'finished', confirmation: null, items: [{ ...job.items[0]!, status: 'saved', bytesDone: 10 }] } });
    expect(screen.getByText(/已保存到手机 · Movies\/TTcut/)).toBeInTheDocument();
    expect(screen.getByText(/相册暂未显示/)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.close));
    expect(screen.queryByText(/已保存到手机/)).toBeNull();
  });

  it('offers a new phone for a job whose phone is gone, and moves it there', async () => {
    const { api, emit } = fakeApi(ready);
    api.retargetSend.mockResolvedValue({});
    render(<AndroidTransferProvider enabled><PhoneSendTray copy={copy} /></AndroidTransferProvider>);
    emit({ type: 'send', job: {
      jobId: 's2', targetLabel: 'Pixel', folder: 'Movies/TTcut', status: 'waiting_for_device', confirmation: null,
      items: [{ itemId: 'x', name: 'all.mp4', size: 10, status: 'waiting', bytesDone: 0, remotePath: null, errorCode: null }],
    } as AndroidSendJob });
    expect(screen.getByText(copy.waitingDevice)).toBeInTheDocument();
    fireEvent.click(screen.getByText(copy.choosePhone));
    const confirm = await screen.findByText(copy.confirm);
    await waitFor(() => expect(confirm).not.toBeDisabled());
    fireEvent.click(confirm);
    expect(api.retargetSend).toHaveBeenCalledWith('s2', { deviceId: 'dev1', storageId: 'st1' });
  });
});
