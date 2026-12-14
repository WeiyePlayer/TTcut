import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AndroidTransferApi, SelectedVideo } from '../shared/api';
import type {
  AndroidConnectionState,
  AndroidDeviceSummary,
  AndroidExportSendStatus,
  AndroidFolderEntry,
  AndroidImportJob,
  AndroidSendJob,
  AndroidTransferErrorCode,
  AndroidVideoSummary,
} from '../shared/android-transfer';
import { errorCode, interpolate, type Messages } from './i18n';

type Copy = Messages['android'];
export type PhoneTarget = { deviceId: string; storageId: string };
export type PhoneSaveChoice = { enabled: boolean; target: PhoneTarget | null };
type ExportSendState = { status: AndroidExportSendStatus | 'awaiting_choice'; jobId: string | null; errorCode: string | null };

type AndroidContextValue = {
  available: boolean;
  connection: AndroidConnectionState | null;
  /** Keeps the phone connection open while the caller is mounted; returns its release. */
  acquire(): () => void;
  refresh(): Promise<void>;
  importJobs: Record<string, AndroidImportJob>;
  sendJobs: AndroidSendJob[];
  exportSends: Record<string, ExportSendState>;
  saveChoice: PhoneSaveChoice;
  setSaveChoice(choice: PhoneSaveChoice): void;
  /** After importing from a phone: turn saving on and preselect that phone. */
  preferDevice(deviceId: string): void;
  /** Saves an export's outputs to `target`, or to the current choice when omitted. */
  sendExport(taskId: string, target?: PhoneTarget): Promise<void>;
  dismissExport(taskId: string): void;
  dismissJob(jobId: string): void;
  dismissedJobs: ReadonlySet<string>;
};

const disabledContext: AndroidContextValue = {
  available: false,
  connection: null,
  acquire: () => () => undefined,
  refresh: async () => undefined,
  importJobs: {},
  sendJobs: [],
  exportSends: {},
  saveChoice: { enabled: false, target: null },
  setSaveChoice: () => undefined,
  preferDevice: () => undefined,
  sendExport: async () => undefined,
  dismissExport: () => undefined,
  dismissJob: () => undefined,
  dismissedJobs: new Set(),
};

const AndroidContext = createContext<AndroidContextValue>(disabledContext);

export function useAndroidTransfer(): AndroidContextValue {
  return useContext(AndroidContext);
}

function androidApi(): AndroidTransferApi | null {
  return typeof window !== 'undefined' ? window.ttcut?.android ?? null : null;
}

/** Holds phone connection state, send jobs and the export → phone choice for the whole app. */
export function AndroidTransferProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const api = enabled ? androidApi() : null;
  const [connection, setConnection] = useState<AndroidConnectionState | null>(null);
  const [importJobs, setImportJobs] = useState<Record<string, AndroidImportJob>>({});
  const [sendJobs, setSendJobs] = useState<AndroidSendJob[]>([]);
  const [exportSends, setExportSends] = useState<Record<string, ExportSendState>>({});
  const [saveChoice, setSaveChoiceState] = useState<PhoneSaveChoice>({ enabled: false, target: null });
  const [dismissedJobs, setDismissedJobs] = useState<ReadonlySet<string>>(new Set());
  const holders = useRef(0);
  const saveChoiceRef = useRef(saveChoice);
  saveChoiceRef.current = saveChoice;

  useEffect(() => {
    if (!api) return undefined;
    void api.sendJobs().then((jobs) => setSendJobs(jobs)).catch(() => undefined);
    return api.onEvent((event) => {
      if (event.type === 'connection') setConnection(event.state);
      else if (event.type === 'import') setImportJobs((current) => ({ ...current, [event.job.jobId]: event.job }));
      else if (event.type === 'send') {
        setSendJobs((current) => {
          const index = current.findIndex((job) => job.jobId === event.job.jobId);
          if (index < 0) return [...current, event.job];
          const next = [...current];
          next[index] = event.job;
          return next;
        });
      } else {
        setExportSends((current) => ({ ...current, [event.taskId]: { status: event.status, jobId: event.jobId, errorCode: event.errorCode } }));
      }
    });
  }, [api]);

  // A chosen phone that disconnected is never silently replaced by the next phone plugged in.
  useEffect(() => {
    const target = saveChoice.target;
    if (!target || !connection) return;
    const device = connection.devices.find((candidate) => candidate.deviceId === target.deviceId);
    if (!device || !device.storages.some((storage) => storage.storageId === target.storageId)) {
      setSaveChoiceState((current) => ({ ...current, target: null }));
    }
  }, [connection, saveChoice.target]);

  const acquire = useCallback(() => {
    if (!api) return () => undefined;
    holders.current += 1;
    if (holders.current === 1) void api.connect().then(setConnection).catch(() => undefined);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holders.current -= 1;
      if (holders.current === 0) void api.release().catch(() => undefined);
    };
  }, [api]);

  const refresh = useCallback(async () => {
    if (!api) return;
    setConnection(await api.refresh());
  }, [api]);

  // Device ids live only as long as the connection: keep it open from the moment saving to a
  // phone is chosen until the user turns it off, across page changes and the whole export.
  useEffect(() => (saveChoice.enabled ? acquire() : undefined), [acquire, saveChoice.enabled]);

  const sendExport = useCallback(async (taskId: string, target?: PhoneTarget) => {
    if (!api) return;
    const choice = saveChoiceRef.current;
    const resolved = target ?? (choice.enabled ? choice.target : null);
    if (!resolved) {
      if (choice.enabled || target) setExportSends((current) => ({ ...current, [taskId]: { status: 'awaiting_choice', jobId: null, errorCode: null } }));
      return;
    }
    try {
      const result = await api.sendExportOutputs(taskId, resolved);
      setExportSends((current) => ({ ...current, [taskId]: current[taskId]?.status === 'queued' ? current[taskId]! : { status: result.status, jobId: result.jobId, errorCode: null } }));
    } catch (error) {
      const code = errorCode(error);
      // The chosen phone went away; ask for a phone instead of reporting a failed save.
      const lost = code === 'ANDROID_DEVICE_NOT_FOUND' || code === 'ANDROID_SESSION_EXPIRED' || code === 'ANDROID_DEVICE_DISCONNECTED';
      setExportSends((current) => ({ ...current, [taskId]: lost ? { status: 'awaiting_choice', jobId: null, errorCode: null } : { status: 'failed', jobId: null, errorCode: code } }));
    }
  }, [api]);

  const value = useMemo<AndroidContextValue>(() => (api ? {
    available: true,
    connection,
    acquire,
    refresh,
    importJobs,
    sendJobs,
    exportSends,
    saveChoice,
    setSaveChoice: setSaveChoiceState,
    preferDevice: (deviceId) => {
      const device = connection?.devices.find((candidate) => candidate.deviceId === deviceId);
      const storage = device ? defaultStorage(device) : null;
      setSaveChoiceState({ enabled: true, target: device && storage ? { deviceId, storageId: storage } : null });
    },
    sendExport,
    dismissExport: (taskId) => setExportSends((current) => {
      const next = { ...current };
      delete next[taskId];
      return next;
    }),
    dismissJob: (jobId) => setDismissedJobs((current) => new Set([...current, jobId])),
    dismissedJobs,
  } : disabledContext), [api, connection, acquire, refresh, importJobs, sendJobs, exportSends, saveChoice, sendExport, dismissedJobs]);

  return <AndroidContext.Provider value={value}>{children}</AndroidContext.Provider>;
}

function defaultStorage(device: AndroidDeviceSummary): string | null {
  return (device.storages.find((storage) => !storage.removable) ?? device.storages[0])?.storageId ?? null;
}

/** Holds the connection open while mounted and `active`. */
function useConnection(active = true): AndroidConnectionState | null {
  const { acquire, connection } = useAndroidTransfer();
  useEffect(() => (active ? acquire() : undefined), [acquire, active]);
  return connection;
}

export function formatBytes(value: number): string {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

function connectionMessage(state: AndroidConnectionState | null, copy: Copy): string {
  if (!state) return copy.connecting;
  switch (state.status) {
    case 'iphone_only': return copy.iphoneOnly;
    case 'unclassified': return copy.unclassified;
    case 'busy': return copy.busy;
    case 'helper_unavailable': return copy.helperUnavailable;
    default: return copy.waiting;
  }
}

/** Instructions and status shown while no Android phone is ready. */
function ConnectHelp({ state, copy, onRetry }: { state: AndroidConnectionState | null; copy: Copy; onRetry: () => void }) {
  return (
    <div className="phone-connect-help">
      <ol>
        <li>{copy.step1}</li>
        <li>{copy.step2}</li>
        <li>{copy.step3}</li>
      </ol>
      <p className="phone-status" role="status">{connectionMessage(state, copy)}</p>
      <p className="phone-hint">{copy.modeHint}</p>
      <button className="secondary" type="button" onClick={onRetry}>{copy.redetect}</button>
    </div>
  );
}

function DeviceFields({ state, target, onChange, copy }: {
  state: AndroidConnectionState;
  target: PhoneTarget | null;
  onChange: (target: PhoneTarget) => void;
  copy: Copy;
}) {
  const device = state.devices.find((candidate) => candidate.deviceId === target?.deviceId) ?? null;
  const label = (candidate: AndroidDeviceSummary) => (state.devices.filter((other) => other.displayName === candidate.displayName).length > 1 && candidate.identityTag
    ? `${candidate.displayName} · ${candidate.identityTag}` : candidate.displayName);
  return (
    <div className="phone-device-fields">
      <label>
        <span>{copy.device}</span>
        <select value={target?.deviceId ?? ''} onChange={(event) => {
          const next = state.devices.find((candidate) => candidate.deviceId === event.currentTarget.value);
          const storage = next ? defaultStorage(next) : null;
          if (next && storage) onChange({ deviceId: next.deviceId, storageId: storage });
        }}>
          {!target && <option value="" disabled>{copy.choosePhone}</option>}
          {state.devices.map((candidate) => <option key={candidate.deviceId} value={candidate.deviceId}>{label(candidate)}</option>)}
        </select>
      </label>
      {device && device.storages.length > 1 && (
        <label>
          <span>{copy.storage}</span>
          <select value={target?.storageId ?? ''} onChange={(event) => onChange({ deviceId: device.deviceId, storageId: event.currentTarget.value })}>
            {device.storages.map((storage) => <option key={storage.storageId} value={storage.storageId}>{storage.label}{storage.freeBytes !== null ? ` · ${formatBytes(storage.freeBytes)}` : ''}</option>)}
          </select>
        </label>
      )}
      {device && !device.trustedIdentity && <p className="phone-hint">{copy.untrusted}</p>}
    </div>
  );
}

/**
 * "Also save a copy to the phone gallery", shown wherever an export starts. `compact` fits
 * hover menus: no pickers, and with several phones the choice is made after the export.
 */
export function PhoneSaveOption({ copy, compact = false }: { copy: Copy; compact?: boolean }) {
  const { available, saveChoice, setSaveChoice, refresh } = useAndroidTransfer();
  const state = useConnection(available && saveChoice.enabled);
  // With exactly one phone connected and nothing chosen yet, show it as the choice before export.
  useEffect(() => {
    if (!saveChoice.enabled || saveChoice.target || state?.devices.length !== 1) return;
    const only = state.devices[0]!;
    const storage = defaultStorage(only);
    if (storage) setSaveChoice({ enabled: true, target: { deviceId: only.deviceId, storageId: storage } });
  }, [saveChoice, state, setSaveChoice]);
  if (!available) return null;
  if (compact) {
    const device = state?.devices.find((candidate) => candidate.deviceId === saveChoice.target?.deviceId);
    return (
      <label className="export-checkbox phone-save-compact">
        <input type="checkbox" checked={saveChoice.enabled} onChange={(event) => setSaveChoice({ enabled: event.currentTarget.checked, target: saveChoice.target })} />
        <span className="export-checkbox-control" aria-hidden="true"><span className="export-checkbox-gloss" /></span>
        <span className="export-checkbox-text">{copy.savePhone}{saveChoice.enabled && <small>{device ? device.displayName : state?.devices.length ? copy.choosePhoneLater : copy.noPhone}</small>}</span>
      </label>
    );
  }
  return (
    <div className="phone-save-option">
      <label className="export-checkbox">
        <input type="checkbox" checked={saveChoice.enabled} onChange={(event) => setSaveChoice({ enabled: event.currentTarget.checked, target: saveChoice.target })} />
        <span className="export-checkbox-control" aria-hidden="true"><span className="export-checkbox-gloss" /></span>
        <span className="export-checkbox-text">{copy.savePhone}</span>
      </label>
      {saveChoice.enabled && (state?.devices.length
        ? <DeviceFields state={state} target={saveChoice.target} copy={copy} onChange={(target) => setSaveChoice({ enabled: true, target })} />
        : <div className="phone-save-missing"><span>{connectionMessage(state, copy)}</span><button className="secondary" type="button" onClick={() => void refresh()}>{copy.redetect}</button><small>{copy.choosePhoneLater}</small></div>)}
      {!saveChoice.enabled && <small className="phone-hint">{copy.savePhoneNote}</small>}
    </div>
  );
}

/** Modal for picking a phone and storage, e.g. to save an export after it finished. */
export function PhoneTargetPicker({ copy, onPick, onClose }: { copy: Copy; onPick: (target: PhoneTarget) => void; onClose: () => void }) {
  const { refresh } = useAndroidTransfer();
  const state = useConnection();
  const [target, setTarget] = useState<PhoneTarget | null>(null);
  useEffect(() => {
    if (target || state?.devices.length !== 1) return;
    const storage = defaultStorage(state.devices[0]!);
    if (storage) setTarget({ deviceId: state.devices[0]!.deviceId, storageId: storage });
  }, [state, target]);
  return (
    <div className="modal-backdrop" onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <div className="modal phone-picker" role="dialog" aria-modal="true" aria-labelledby="phone-picker-title">
        <h2 id="phone-picker-title">{copy.choosePhone}</h2>
        {state?.devices.length
          ? <DeviceFields state={state} target={target} onChange={setTarget} copy={copy} />
          : <ConnectHelp state={state} copy={copy} onRetry={() => void refresh()} />}
        <div>
          <button className="secondary" type="button" onClick={onClose}>{copy.cancel}</button>
          <button className="primary" type="button" disabled={!target} onClick={() => { if (target) onPick(target); }}>{copy.confirm}</button>
        </div>
      </div>
    </div>
  );
}

function itemStatusText(status: AndroidImportJob['items'][number]['status'], copy: Copy): string {
  return {
    waiting: copy.statusWaiting, copying: copy.statusCopying, verifying: copy.statusVerifying,
    ready: copy.statusReady, failed: copy.statusFailed, cancelled: copy.statusCancelled,
  }[status];
}

/** Error text for transfer failures shown in the import list and the send tray. */
export function transferErrorText(code: string | null, copy: Copy, folder = 'Movies/TTcut'): string {
  switch (code as AndroidTransferErrorCode | null) {
    case 'ANDROID_STORAGE_FULL': return copy.storageFull;
    case 'ANDROID_FILE_TOO_LARGE_FOR_STORAGE': return copy.tooLarge;
    case 'ANDROID_WRITE_UNCONFIRMED': return interpolate(copy.needsCheck, { folder });
    case 'ANDROID_SOURCE_CHANGED': return copy.sourceChanged;
    case 'ANDROID_FOLDER_UNWRITABLE': return copy.folderUnwritable;
    case 'ANDROID_DEVICE_DISCONNECTED': case 'ANDROID_SESSION_EXPIRED': case 'ANDROID_DEVICE_NOT_FOUND': return copy.waitingDevice;
    case 'ANDROID_DEVICE_BUSY': return copy.busy;
    case 'ANDROID_HELPER_UNAVAILABLE': return copy.helperUnavailable;
    default: return copy.failed;
  }
}

/** Picks videos on an Android phone and copies them to the computer before editing. */
export function PhoneImportDialog({ copy, onClose, onImported }: {
  copy: Copy;
  onClose: () => void;
  onImported: (videos: SelectedVideo[], deviceId: string) => void;
}) {
  const api = androidApi();
  const { refresh, importJobs, preferDevice } = useAndroidTransfer();
  const state = useConnection();
  const [target, setTarget] = useState<PhoneTarget | null>(null);
  const [tab, setTab] = useState<'recent' | 'browse'>('recent');
  const [videos, setVideos] = useState<AndroidVideoSummary[]>([]);
  const [folders, setFolders] = useState<Array<AndroidFolderEntry & { path: string }>>([]);
  const [trail, setTrail] = useState<Array<{ objectId: string | null; name: string }>>([{ objectId: null, name: '' }]);
  const [scope, setScope] = useState<{ count: number; truncated: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Map<string, AndroidVideoSummary>>(new Map());
  const [started, setStarted] = useState<AndroidImportJob | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const job = started ? importJobs[started.jobId] ?? started : null;

  useEffect(() => {
    if (target && state?.devices.some((device) => device.deviceId === target.deviceId)) return;
    const first = state?.devices[0];
    const storage = first ? defaultStorage(first) : null;
    setTarget(first && storage ? { deviceId: first.deviceId, storageId: storage } : null);
    setSelected(new Map());
  }, [state, target]);

  const folderId = trail[trail.length - 1]!.objectId;
  useEffect(() => {
    if (!api || !target || started) return;
    let cancelled = false;
    setLoading(true);
    setListError(null);
    const load = tab === 'recent'
      ? api.recentVideos(target).then((result) => {
        if (cancelled) return;
        setVideos(result.videos);
        setFolders([]);
        setScope({ count: result.scanned.length, truncated: result.truncated });
      })
      : api.listFolder({ ...target, folderId }).then((result) => {
        if (cancelled) return;
        setVideos(result.videos);
        setFolders(result.folders.map((folder) => ({ ...folder, path: result.folder })));
        setScope(null);
      });
    void load.catch((error) => { if (!cancelled) setListError(errorCode(error)); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [api, target, tab, folderId, started]);

  const totalBytes = [...selected.values()].reduce((sum, video) => sum + video.size, 0);
  const toggle = (video: AndroidVideoSummary) => setSelected((current) => {
    const next = new Map(current);
    if (next.has(video.objectId)) next.delete(video.objectId);
    else next.set(video.objectId, video);
    return next;
  });
  const startCopy = async () => {
    if (!api || !target || !selected.size) return;
    setStartError(null);
    try {
      setStarted(await api.startImport({ deviceId: target.deviceId, objectIds: [...selected.keys()] }));
    } catch (error) {
      setStartError(errorCode(error));
    }
  };
  const close = () => {
    if (job?.status === 'running' && api) void api.cancelImport(job.jobId);
    onClose();
  };
  const ready = job?.items.filter((item) => item.status === 'ready' && !item.unsupported) ?? [];
  const missing = job?.status !== 'running' ? job?.items.filter((item) => item.status !== 'ready') ?? [] : [];
  const startEditing = async () => {
    if (!api || !job) return;
    const accepted = await api.acceptImport(job.jobId);
    preferDevice(job.deviceId);
    onImported(accepted, job.deviceId);
  };
  const time = (video: AndroidVideoSummary) => {
    const value = video.capturedAtMs ?? video.modifiedAtMs;
    return value ? new Date(value).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  };

  return (
    <div className="modal-backdrop" onKeyDown={(event) => { if (event.key === 'Escape') close(); }}>
      <div className="modal phone-import" role="dialog" aria-modal="true" aria-labelledby="phone-import-title">
        <header className="phone-import-header">
          <h2 id="phone-import-title">{copy.importFromPhone}</h2>
          <small>{copy.androidOnly}</small>
        </header>
        {!state?.devices.length || !target ? (
          <ConnectHelp state={state} copy={copy} onRetry={() => void refresh()} />
        ) : job ? (
          <div className="phone-import-progress">
            <ul className="phone-list">
              {job.items.map((item) => (
                <li key={item.itemId}>
                  <span className="phone-name">{item.name}</span>
                  <span className="phone-meta">{item.status === 'copying' && item.size ? `${Math.round((item.bytesDone / item.size) * 100)}%` : itemStatusText(item.status, copy)}</span>
                  {item.unsupported && <small className="phone-error">{copy.unsupported}</small>}
                  {item.errorCode && item.status === 'failed' && <small className="phone-error">{transferErrorText(item.errorCode, copy)}</small>}
                  {(item.status === 'failed' || item.status === 'cancelled') && job.status !== 'running' && api && (
                    <button className="secondary" type="button" onClick={() => void api.retryImport(job.jobId, item.itemId).catch((error) => setStartError(errorCode(error)))}>{copy.retry}</button>
                  )}
                </li>
              ))}
            </ul>
            {job.status !== 'running' && ready.length > 0 && <p className="phone-status" role="status">{copy.importDone}</p>}
            {missing.length > 0 && ready.length > 0 && <p className="phone-hint">{interpolate(copy.notImported, { names: missing.map((item) => item.name).join('、') })}</p>}
            {startError && <p className="phone-error" role="alert">{transferErrorText(startError, copy)}</p>}
          </div>
        ) : (
          <div className="phone-import-browser">
            <DeviceFields state={state} target={target} copy={copy} onChange={(next) => { setTarget(next); setSelected(new Map()); setTrail([{ objectId: null, name: '' }]); }} />
            <div className="phone-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={tab === 'recent'} className={tab === 'recent' ? 'is-active' : ''} onClick={() => setTab('recent')}>{copy.recent}</button>
              <button type="button" role="tab" aria-selected={tab === 'browse'} className={tab === 'browse' ? 'is-active' : ''} onClick={() => setTab('browse')}>{copy.browse}</button>
            </div>
            {tab === 'browse' && (
              <nav className="phone-trail">
                {trail.length > 1 && <button className="secondary" type="button" onClick={() => setTrail((current) => current.slice(0, -1))}>{copy.up}</button>}
                <span>{trail.map((step) => step.name || copy.storageRoot).join(' / ')}</span>
              </nav>
            )}
            {loading ? <p className="phone-status" role="status">{copy.scanning}</p> : listError ? <p className="phone-error" role="alert">{transferErrorText(listError, copy)}</p> : (
              <ul className="phone-list">
                {folders.map((folder) => (
                  <li key={folder.objectId}>
                    <button className="phone-folder" type="button" onClick={() => setTrail((current) => [...current, { objectId: folder.objectId, name: folder.name }])}>{folder.name}</button>
                  </li>
                ))}
                {videos.map((video) => (
                  <li key={video.objectId}>
                    <label className="phone-video">
                      <input type="checkbox" checked={selected.has(video.objectId)} onChange={() => toggle(video)} />
                      <span className="phone-name">{video.name}</span>
                      <span className="phone-meta">{time(video)}</span>
                      <span className="phone-meta">{formatBytes(video.size)}</span>
                    </label>
                  </li>
                ))}
                {!folders.length && !videos.length && <li className="phone-hint">{copy.noVideos}</li>}
              </ul>
            )}
            {scope && !loading && <p className="phone-hint">{interpolate(copy.scannedScope, { count: scope.count })}{scope.truncated ? ` ${copy.truncated}` : ''}</p>}
            {startError && <p className="phone-error" role="alert">{transferErrorText(startError, copy)}</p>}
          </div>
        )}
        <footer className="phone-import-footer">
          {!job && target && <div className="phone-summary"><span>{copy.copyTo}</span><strong>{interpolate(copy.selectedSummary, { count: selected.size, size: formatBytes(totalBytes) })}</strong><small>{copy.diskNote}</small></div>}
          <div className="phone-actions">
            {job?.status === 'running'
              ? <button className="secondary" type="button" onClick={() => api && void api.cancelImport(job.jobId)}>{copy.cancelCopy}</button>
              : <button className="secondary" type="button" onClick={close}>{copy.close}</button>}
            {!job && <button className="primary" type="button" disabled={!selected.size} onClick={() => void startCopy()}>{copy.copyToComputer}</button>}
            {job && job.status !== 'running' && <button className="primary" type="button" disabled={!ready.length} onClick={() => void startEditing()}>{copy.startEditing}</button>}
          </div>
        </footer>
      </div>
    </div>
  );
}

function jobSummary(job: AndroidSendJob, copy: Copy): string {
  const total = job.items.length;
  const saved = job.items.filter((item) => item.status === 'saved').length;
  if (job.status === 'running' || job.status === 'queued') {
    const bytes = job.items.reduce((sum, item) => sum + item.size, 0);
    const done = job.items.reduce((sum, item) => sum + item.bytesDone, 0);
    return interpolate(copy.sending, { done: saved, total, percent: bytes ? Math.floor((done / bytes) * 100) : 0 });
  }
  if (job.status === 'waiting_for_device') return copy.waitingDevice;
  if (job.status === 'awaiting_confirmation') return job.confirmation === 'warning' ? copy.warningConfirm : copy.resumePrompt;
  if (saved === total) return interpolate(copy.saved, { folder: job.folder });
  if (job.status === 'cancelled' && saved === 0) return copy.statusCancelled;
  const failure = job.items.find((item) => item.status !== 'saved' && item.errorCode);
  const base = saved ? interpolate(copy.savedPartly, { saved, total }) : copy.failed;
  return failure ? `${base} · ${transferErrorText(failure.errorCode, copy, job.folder)}` : base;
}

/** Status of saves to the phone, visible on every page until dismissed. */
export function PhoneSendTray({ copy }: { copy: Copy }) {
  const api = androidApi();
  const { available, sendJobs, exportSends, sendExport, dismissExport, dismissJob, dismissedJobs } = useAndroidTransfer();
  const [picking, setPicking] = useState<{ kind: 'export'; taskId: string } | { kind: 'job'; jobId: string } | null>(null);
  if (!available || !api) return null;
  const linkedJobs = new Set(Object.values(exportSends).map((state) => state.jobId).filter(Boolean));
  const pendingExports = Object.entries(exportSends).filter(([, state]) => state.status !== 'queued' || !state.jobId);
  const jobs = sendJobs.filter((job) => !dismissedJobs.has(job.jobId) && (linkedJobs.has(job.jobId) || job.status !== 'cancelled'));
  if (!pendingExports.length && !jobs.length && !picking) return null;
  return (
    <aside className="phone-tray" aria-live="polite">
      {pendingExports.map(([taskId, state]) => (
        <div className="phone-tray-row" key={taskId}>
          <span>{state.status === 'awaiting_choice' ? copy.waitingChoice
            : state.status === 'armed' ? interpolate(copy.sending, { done: 0, total: '…', percent: 0 })
              : state.status === 'nothing_to_send' ? copy.nothingToSend
                : transferErrorText(state.errorCode, copy)}</span>
          {(state.status === 'awaiting_choice' || state.status === 'failed') && <button className="secondary" type="button" onClick={() => setPicking({ kind: 'export', taskId })}>{copy.choosePhone}</button>}
          {state.status !== 'armed' && <button className="secondary" type="button" onClick={() => dismissExport(taskId)}>{state.status === 'awaiting_choice' ? copy.dismiss : copy.close}</button>}
        </div>
      ))}
      {jobs.map((job) => {
        const finished = job.status === 'finished' || job.status === 'cancelled';
        const allSaved = job.items.every((item) => item.status === 'saved');
        const retryable = job.items.filter((item) => item.status === 'failed' || item.status === 'needs_check' || item.status === 'cancelled');
        return (
          <div className="phone-tray-row" key={job.jobId}>
            <span>
              <strong>{job.targetLabel}</strong> {jobSummary(job, copy)}
              {finished && allSaved && <small>{interpolate(copy.savedHint, { folder: job.folder })}</small>}
            </span>
            {job.status === 'awaiting_confirmation' && <button className="primary" type="button" onClick={() => void api.confirmSend(job.jobId, job.confirmation === 'warning')}>{job.confirmation === 'warning' ? copy.confirmSend : copy.resume}</button>}
            {job.status === 'waiting_for_device' && <button className="secondary" type="button" onClick={() => setPicking({ kind: 'job', jobId: job.jobId })}>{copy.choosePhone}</button>}
            {finished && retryable.length > 0 && <button className="secondary" type="button" onClick={() => { for (const item of retryable) void api.retrySend(job.jobId, item.itemId).catch(() => undefined); }}>{copy.retry}</button>}
            {!finished && job.status !== 'running' && <button className="secondary" type="button" onClick={() => void api.cancelSend(job.jobId)}>{job.status === 'awaiting_confirmation' ? copy.discard : copy.cancel}</button>}
            {job.status === 'running' && <button className="secondary" type="button" onClick={() => void api.cancelSend(job.jobId)}>{copy.cancel}</button>}
            {finished && <button className="secondary" type="button" onClick={() => dismissJob(job.jobId)}>{copy.close}</button>}
          </div>
        );
      })}
      {picking && (
        <PhoneTargetPicker
          copy={copy}
          onClose={() => setPicking(null)}
          onPick={(target) => {
            const current = picking;
            setPicking(null);
            if (current.kind === 'export') {
              dismissExport(current.taskId);
              void sendExport(current.taskId, target);
            } else {
              void api.retargetSend(current.jobId, target).catch(() => undefined);
            }
          }}
        />
      )}
    </aside>
  );
}

/** "Save to phone" on a finished export, for users who did not tick the option beforehand. */
export function SaveToPhoneButton({ taskId, copy }: { taskId: string; copy: Copy }) {
  const { available, exportSends, sendExport } = useAndroidTransfer();
  const [picking, setPicking] = useState(false);
  if (!available) return null;
  const state = exportSends[taskId];
  return (
    <>
      <button className="secondary" type="button" disabled={state?.status === 'queued' || state?.status === 'armed'} onClick={() => setPicking(true)}>{copy.saveToPhone}</button>
      {picking && <PhoneTargetPicker copy={copy} onClose={() => setPicking(false)} onPick={(target) => { setPicking(false); void sendExport(taskId, target); }} />}
    </>
  );
}
