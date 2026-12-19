import { Icon } from './Icon';
import { Modal } from './Modal';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AndroidTransferApi, SelectedVideo } from '../shared/api';
import type {
  AndroidConnectionState,
  AndroidDeviceSummary,
  AndroidExportSendStatus,
  AndroidFolderEntry,
  AndroidImportJob,
  AndroidRecentVideos,
  AndroidSendJob,
  AndroidTransferErrorCode,
  AndroidVideoSummary,
} from '../shared/android-transfer';
import { phoneBytes, phoneStagePercent } from '../domain/phone-send-progress';
import { errorCode, interpolate, type Messages } from './i18n';

type Copy = Messages['android'];
export type PhoneTarget = { deviceId: string; storageId: string };
export type PhoneSaveChoice = { enabled: boolean; target: PhoneTarget | null };
export type ExportSendState = {
  status: AndroidExportSendStatus | 'awaiting_choice';
  jobId: string | null;
  errorCode: string | null;
  /** The phone chosen when the export started, shown before its send job exists. */
  targetLabel: string | null;
};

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
  /** Forgets an export's phone save, e.g. after the user keeps the output on the computer only. */
  dismissExport(taskId: string): void;
  /** Moves a send job's unsent items to another phone; exports linked to it follow the new job. */
  retargetJob(jobId: string, target: PhoneTarget): Promise<void>;
  /**
   * Claims an import job for handing to editing. Only the first claim succeeds, so closing and
   * reopening the dialog, late or repeated events and remounts never start editing twice.
   */
  claimImport(jobId: string): boolean;
  /** Releases a claim after handing over failed, so the user can try again. */
  releaseImport(jobId: string): void;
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
  retargetJob: async () => undefined,
  claimImport: () => false,
  releaseImport: () => undefined,
};

const AndroidContext = createContext<AndroidContextValue>(disabledContext);

export function useAndroidTransfer(): AndroidContextValue {
  return useContext(AndroidContext);
}

function androidApi(): AndroidTransferApi | null {
  return typeof window !== 'undefined' ? window.ttcut?.android ?? null : null;
}

function deviceLabel(connection: AndroidConnectionState | null, deviceId: string): string | null {
  return connection?.devices.find((device) => device.deviceId === deviceId)?.displayName ?? null;
}

/** Holds phone connection state, send jobs and the export → phone choice for the whole app. */
export function AndroidTransferProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const api = enabled ? androidApi() : null;
  const [connection, setConnection] = useState<AndroidConnectionState | null>(null);
  const [importJobs, setImportJobs] = useState<Record<string, AndroidImportJob>>({});
  const [sendJobs, setSendJobs] = useState<AndroidSendJob[]>([]);
  const [exportSends, setExportSends] = useState<Record<string, ExportSendState>>({});
  const [saveChoice, setSaveChoiceState] = useState<PhoneSaveChoice>({ enabled: false, target: null });
  const holders = useRef(0);
  const claimedImports = useRef(new Set<string>());
  const saveChoiceRef = useRef(saveChoice);
  saveChoiceRef.current = saveChoice;
  const connectionRef = useRef(connection);
  connectionRef.current = connection;

  useEffect(() => {
    if (!api) return undefined;
    // The snapshot may arrive after newer 'send' events; those stay, the snapshot only adds jobs.
    void api.sendJobs().then((jobs) => setSendJobs((current) => {
      const known = new Set(current.map((job) => job.jobId));
      return [...jobs.filter((job) => !known.has(job.jobId)), ...current];
    })).catch(() => undefined);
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
      } else if (event.type === 'export-send') {
        setExportSends((current) => {
          const previous = current[event.taskId];
          // Events of one export arrive in order, but a job already linked is never unlinked by an
          // older 'armed' notice.
          if (previous?.jobId && event.status === 'armed') return current;
          return { ...current, [event.taskId]: { status: event.status, jobId: event.jobId ?? previous?.jobId ?? null, errorCode: event.errorCode, targetLabel: previous?.targetLabel ?? null } };
        });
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
      if (choice.enabled || target) setExportSends((current) => ({ ...current, [taskId]: { status: 'awaiting_choice', jobId: null, errorCode: null, targetLabel: null } }));
      return;
    }
    // The target is fixed now, when the export starts; later changes to the choice do not move it.
    const targetLabel = deviceLabel(connectionRef.current, resolved.deviceId);
    setExportSends((current) => ({ ...current, [taskId]: { status: 'armed', jobId: null, errorCode: null, targetLabel } }));
    try {
      const result = await api.sendExportOutputs(taskId, resolved);
      setExportSends((current) => {
        const previous = current[taskId];
        if (previous && previous.status !== 'armed') return current;
        return { ...current, [taskId]: { status: result.status, jobId: result.jobId ?? previous?.jobId ?? null, errorCode: null, targetLabel } };
      });
    } catch (error) {
      const code = errorCode(error);
      // The chosen phone went away; ask for a phone instead of reporting a failed save.
      const lost = code === 'ANDROID_DEVICE_NOT_FOUND' || code === 'ANDROID_SESSION_EXPIRED' || code === 'ANDROID_DEVICE_DISCONNECTED';
      setExportSends((current) => ({ ...current, [taskId]: lost ? { status: 'awaiting_choice', jobId: null, errorCode: null, targetLabel: null } : { status: 'failed', jobId: null, errorCode: code, targetLabel } }));
    }
  }, [api]);

  const retargetJob = useCallback(async (jobId: string, target: PhoneTarget) => {
    if (!api) return;
    const next = await api.retargetSend(jobId, target);
    setSendJobs((current) => (current.some((job) => job.jobId === next.jobId) ? current : [...current, next]));
    setExportSends((current) => {
      let changed = false;
      const updated = { ...current };
      for (const [taskId, state] of Object.entries(current)) {
        if (state.jobId !== jobId) continue;
        updated[taskId] = { ...state, status: 'queued', jobId: next.jobId, targetLabel: next.targetLabel };
        changed = true;
      }
      return changed ? updated : current;
    });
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
    retargetJob,
    claimImport: (jobId) => {
      if (claimedImports.current.has(jobId)) return false;
      claimedImports.current.add(jobId);
      return true;
    },
    releaseImport: (jobId) => { claimedImports.current.delete(jobId); },
  } : disabledContext), [api, connection, acquire, refresh, importJobs, sendJobs, exportSends, saveChoice, sendExport, retargetJob]);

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
    <Modal onDismiss={onClose}>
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
    </Modal>
  );
}

function itemStatusText(status: AndroidImportJob['items'][number]['status'], copy: Copy): string {
  return {
    waiting: copy.statusWaiting, copying: copy.statusCopying, verifying: copy.statusVerifying,
    ready: copy.statusReady, failed: copy.statusFailed, cancelled: copy.statusCancelled,
  }[status];
}

/** Error text for transfer failures shown in the import list and the send status. */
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

/** True once every item of a finished import is a verified, decodable copy on the computer. */
export function importReadyForEditing(job: AndroidImportJob): boolean {
  return job.status === 'finished' && job.items.length > 0
    && job.items.every((item) => item.status === 'ready' && !item.unsupported && Boolean(item.localPath));
}

// ——— Phone video list ————————————————————————————————————————————————————————————

export type PhoneVideoView = 'list' | 'cover';
const VIEW_STORAGE_KEY = 'ttcut.phoneVideoView';
const LIST_ROW_HEIGHT = 46;
const COVER_ROW_HEIGHT = 172;
const COVER_MIN_WIDTH = 168;
const GRID_GAP = 12;
const OVERSCAN_ROWS = 2;
/** Rows rendered before the list has been measured (and in tests without layout). */
const UNMEASURED_ROWS = 40;

function storedView(): PhoneVideoView {
  try {
    return window.localStorage.getItem(VIEW_STORAGE_KEY) === 'cover' ? 'cover' : 'list';
  } catch {
    return 'list';
  }
}

function videoTime(video: AndroidVideoSummary): string {
  const value = video.capturedAtMs ?? video.modifiedAtMs;
  return value ? new Date(value).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
}

/**
 * Loads phone covers for the videos in view, one at a time: visible ones first, then the next
 * row. Scrolling replaces the queue; results of an older phone or storage are discarded.
 */
function useThumbnails(api: AndroidTransferApi | null, target: PhoneTarget | null, wanted: string[], enabled: boolean) {
  const [images, setImages] = useState<Map<string, string | null>>(new Map());
  const session = target ? `${target.deviceId}:${target.storageId}` : '';
  const sessionRef = useRef(session);
  const queue = useRef<string[]>([]);
  const busy = useRef(false);
  const imagesRef = useRef(images);
  imagesRef.current = images;

  useEffect(() => {
    sessionRef.current = session;
    queue.current = [];
    setImages(new Map());
  }, [session]);

  const pump = useCallback(() => {
    if (busy.current || !api || !target) return;
    const next = queue.current.shift();
    if (!next) return;
    busy.current = true;
    const requested = sessionRef.current;
    void api.thumbnail({ deviceId: target.deviceId, objectId: next })
      .catch(() => null)
      .then((image) => {
        if (sessionRef.current !== requested) return;
        setImages((current) => new Map(current).set(next, image ? `data:${image.mime};base64,${image.data}` : null));
      })
      .finally(() => {
        busy.current = false;
        pump();
      });
  }, [api, target]);

  const wantedKey = wanted.join(',');
  useEffect(() => {
    queue.current = enabled ? wanted.filter((id) => !imagesRef.current.has(id)) : [];
    pump();
    // `wantedKey` stands for `wanted`, which is rebuilt on every render.
  }, [enabled, wantedKey, pump, session]);

  return images;
}

/**
 * Videos as a list or as covers. Both views share selection and order, and only the rows in view
 * (plus a small buffer) are rendered. Switching keeps the first visible file and the focused one.
 */
function PhoneVideoList({ videos, folders, view, selected, onToggle, onOpenFolder, images, onWantedChange, copy }: {
  videos: AndroidVideoSummary[];
  folders: AndroidFolderEntry[];
  view: PhoneVideoView;
  selected: ReadonlyMap<string, AndroidVideoSummary>;
  onToggle: (video: AndroidVideoSummary) => void;
  onOpenFolder: (folder: AndroidFolderEntry) => void;
  images: ReadonlyMap<string, string | null>;
  onWantedChange: (ids: string[]) => void;
  copy: Copy;
}) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ width: 0, height: 0, top: 0 });
  const focused = useRef<string | null>(null);
  const anchor = useRef<string | null>(null);
  const columns = view === 'cover' ? (box.width > 0 ? Math.max(1, Math.floor((box.width + GRID_GAP) / (COVER_MIN_WIDTH + GRID_GAP))) : 3) : 1;
  const rowHeight = view === 'cover' ? COVER_ROW_HEIGHT : LIST_ROW_HEIGHT;
  const rows = Math.ceil(videos.length / columns);
  const firstRow = box.height > 0 ? Math.max(0, Math.floor(box.top / rowHeight) - OVERSCAN_ROWS) : 0;
  const lastRow = box.height > 0 ? Math.min(rows, Math.ceil((box.top + box.height) / rowHeight) + OVERSCAN_ROWS) : Math.min(rows, UNMEASURED_ROWS);
  const shown = videos.slice(firstRow * columns, lastRow * columns);

  const measure = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    setBox((current) => (current.width === element.clientWidth && current.height === element.clientHeight && current.top === element.scrollTop
      ? current : { width: element.clientWidth, height: element.clientHeight, top: element.scrollTop }));
  }, []);
  useLayoutEffect(() => {
    measure();
    const element = scroller.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [measure]);

  // Before the view changes, remember the focused file, or else the first one in view.
  const previousView = useRef(view);
  if (previousView.current !== view) {
    const element = scroller.current;
    const previousColumns = previousView.current === 'cover' ? Math.max(1, Math.floor((box.width + GRID_GAP) / (COVER_MIN_WIDTH + GRID_GAP))) : 1;
    const previousRowHeight = previousView.current === 'cover' ? COVER_ROW_HEIGHT : LIST_ROW_HEIGHT;
    const firstVisible = element && box.height > 0 ? Math.floor(element.scrollTop / previousRowHeight) * previousColumns : 0;
    anchor.current = focused.current ?? videos[Math.min(firstVisible, videos.length - 1)]?.objectId ?? null;
    previousView.current = view;
  }
  useLayoutEffect(() => {
    const id = anchor.current;
    anchor.current = null;
    const element = scroller.current;
    if (!id || !element) return;
    const index = videos.findIndex((video) => video.objectId === id);
    if (index < 0) return;
    const nextColumns = view === 'cover' ? Math.max(1, Math.floor((element.clientWidth + GRID_GAP) / (COVER_MIN_WIDTH + GRID_GAP))) : 1;
    if (element.clientHeight > 0) {
      element.scrollTop = Math.floor(index / nextColumns) * rowHeight;
      measure();
    }
    if (focused.current === id) {
      requestAnimationFrame(() => element.querySelector<HTMLInputElement>(`[data-object-id="${CSS.escape(id)}"] input`)?.focus());
    }
  }, [view, videos, rowHeight, measure]);

  // Covers of the rows in view first, then the next row; the buffer rows above are not fetched.
  const firstVisibleRow = box.height > 0 ? Math.floor(box.top / rowHeight) : 0;
  const lastVisibleRow = box.height > 0 ? Math.ceil((box.top + box.height) / rowHeight) : Math.min(rows, UNMEASURED_ROWS);
  const wanted = view === 'cover'
    ? videos.slice(firstVisibleRow * columns, Math.min(rows, lastVisibleRow + 1) * columns).map((video) => video.objectId)
    : [];
  const wantedKey = wanted.join(',');
  // `wantedKey` stands for `wanted`, which is rebuilt on every render.
  useEffect(() => onWantedChange(wanted), [wantedKey, onWantedChange]);

  return (
    <div className={`phone-video-scroller is-${view}`} ref={scroller} onScroll={measure}>
      {folders.length > 0 && (
        <ul className="phone-list phone-folders">
          {folders.map((folder) => (
            <li key={folder.objectId}><button className="phone-folder" type="button" onClick={() => onOpenFolder(folder)}>{folder.name}</button></li>
          ))}
        </ul>
      )}
      {videos.length > 0 && (
        // The cover grid's padding adds one gap below the last row.
        <div className="phone-video-window" style={{ height: rows * rowHeight + (view === 'cover' ? GRID_GAP : 0) }}>
          <ul
            className={view === 'cover' ? 'phone-cover-grid' : 'phone-list'}
            style={{ transform: `translateY(${firstRow * rowHeight}px)`, ...(view === 'cover' ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridAutoRows: `${rowHeight - GRID_GAP}px` } : {}) }}
          >
            {shown.map((video) => {
              const image = images.get(video.objectId);
              return (
                <li key={video.objectId} data-object-id={video.objectId} className={selected.has(video.objectId) ? 'is-selected' : ''}>
                  <label className={view === 'cover' ? 'phone-cover' : 'phone-video'}>
                    <input
                      type="checkbox"
                      checked={selected.has(video.objectId)}
                      onChange={() => onToggle(video)}
                      onFocus={() => { focused.current = video.objectId; }}
                      onBlur={() => { if (focused.current === video.objectId) focused.current = null; }}
                    />
                    {view === 'cover' && (
                      <span className="phone-cover-image" aria-hidden="true">
                        {image ? <img src={image} alt="" /> : <span className="phone-cover-placeholder">{image === null ? copy.coverUnavailable : ''}</span>}
                      </span>
                    )}
                    <span className="phone-name" title={video.name}>{video.name}</span>
                    {view === 'list' && <span className="phone-meta">{videoTime(video)}</span>}
                    <span className="phone-meta">{formatBytes(video.size)}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {!folders.length && !videos.length && <p className="phone-hint">{copy.noVideos}</p>}
    </div>
  );
}

type Listing = { videos: AndroidVideoSummary[]; folders: Array<AndroidFolderEntry & { path: string }>; recent: AndroidRecentVideos | null };

function scanId(): string {
  return `scan_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Picks videos on an Android phone, copies them to the computer and hands the verified copies to
 * editing in one step. Editing starts by itself only when every chosen video arrived intact.
 */
export function PhoneImportDialog({ copy, onClose, onImported }: {
  copy: Copy;
  onClose: () => void;
  onImported: (videos: SelectedVideo[], deviceId: string) => void;
}) {
  const api = androidApi();
  const { refresh, importJobs, preferDevice, claimImport, releaseImport } = useAndroidTransfer();
  const state = useConnection();
  const [target, setTarget] = useState<PhoneTarget | null>(null);
  const [tab, setTab] = useState<'recent' | 'browse'>('recent');
  const [view, setViewState] = useState<PhoneVideoView>(storedView);
  const [listing, setListing] = useState<Listing>({ videos: [], folders: [], recent: null });
  const [trail, setTrail] = useState<Array<{ objectId: string | null; name: string }>>([{ objectId: null, name: '' }]);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Map<string, AndroidVideoSummary>>(new Map());
  const [showSelected, setShowSelected] = useState(false);
  const [destination, setDestination] = useState<string | null>(null);
  const [started, setStarted] = useState<AndroidImportJob | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [wanted, setWanted] = useState<string[]>([]);
  const cache = useRef(new Map<string, Listing>());
  const job = started ? importJobs[started.jobId] ?? started : null;
  const setView = (next: PhoneVideoView) => {
    setViewState(next);
    try { window.localStorage.setItem(VIEW_STORAGE_KEY, next); } catch { /* the choice is only remembered when storage works */ }
  };
  const images = useThumbnails(api, target, wanted, view === 'cover' && !started);

  useEffect(() => {
    if (target && state?.devices.some((device) => device.deviceId === target.deviceId)) return;
    const first = state?.devices[0];
    const storage = first ? defaultStorage(first) : null;
    setTarget(first && storage ? { deviceId: first.deviceId, storageId: storage } : null);
    setSelected(new Map());
    cache.current.clear();
    setTrail([{ objectId: null, name: '' }]);
  }, [state, target]);

  useEffect(() => {
    if (!api) return;
    void api.importDestination().then(setDestination).catch(() => undefined);
  }, [api]);

  const folderId = trail[trail.length - 1]!.objectId;
  useEffect(() => {
    if (!api || !target || started) return undefined;
    const key = `${target.deviceId}:${target.storageId}:${tab}:${tab === 'browse' ? folderId ?? '' : ''}`;
    const cached = cache.current.get(key);
    if (cached) {
      setListing(cached);
      setListError(null);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setListError(null);
    setListing({ videos: [], folders: [], recent: null });
    let removeBatches: (() => void) | undefined;
    let load: Promise<void>;
    if (tab === 'recent') {
      const id = scanId();
      // Each folder's videos are shown as soon as Main lists it; later folders are appended, so a
      // file the user is about to click never moves.
      removeBatches = api.onEvent((event) => {
        if (cancelled || event.type !== 'recent-batch' || event.scanId !== id) return;
        setListing((current) => {
          const known = new Set(current.videos.map((video) => video.objectId));
          return { ...current, videos: [...current.videos, ...event.videos.filter((video) => !known.has(video.objectId))] };
        });
      });
      load = api.recentVideos({ ...target, scanId: id }).then((result) => {
        if (cancelled) return;
        const next = { videos: result.videos, folders: [], recent: result };
        cache.current.set(key, next);
        setListing(next);
      });
    } else {
      load = api.listFolder({ ...target, folderId }).then((result) => {
        if (cancelled) return;
        const next = { videos: result.videos, folders: result.folders.map((folder) => ({ ...folder, path: result.folder })), recent: null };
        cache.current.set(key, next);
        setListing(next);
      });
    }
    void load.catch((error) => { if (!cancelled) setListError(errorCode(error)); }).finally(() => {
      removeBatches?.();
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; removeBatches?.(); };
  }, [api, target, tab, folderId, started]);

  const totalBytes = [...selected.values()].reduce((sum, video) => sum + video.size, 0);
  const toggle = useCallback((video: AndroidVideoSummary) => setSelected((current) => {
    const next = new Map(current);
    if (next.has(video.objectId)) next.delete(video.objectId);
    else next.set(video.objectId, video);
    return next;
  }), []);
  const startImport = async () => {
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

  // Hands the verified copies to editing exactly once per import job.
  const handOff = useCallback(async (finished: AndroidImportJob) => {
    if (!api || !claimImport(finished.jobId)) return;
    setAcceptError(null);
    try {
      const accepted = await api.acceptImport(finished.jobId);
      if (!accepted.length) throw new Error('ANDROID_IMPORT_VERIFY_FAILED');
      preferDevice(finished.deviceId);
      onImported(accepted, finished.deviceId);
    } catch (error) {
      releaseImport(finished.jobId);
      setAcceptError(errorCode(error));
    }
  }, [api, claimImport, releaseImport, preferDevice, onImported]);

  useEffect(() => {
    if (job && importReadyForEditing(job)) void handOff(job);
  }, [job, handOff]);

  const ready = job?.items.filter((item) => item.status === 'ready' && !item.unsupported && item.localPath) ?? [];
  const unsupported = job?.items.filter((item) => item.status === 'ready' && item.unsupported) ?? [];
  const missing = job && job.status !== 'running' ? job.items.filter((item) => item.status === 'failed' || item.status === 'cancelled') : [];
  const stopped = Boolean(job && job.status !== 'running' && !importReadyForEditing(job));
  const truncatedFolders = listing.recent?.truncatedFolders ?? [];

  return (
    <Modal onDismiss={() => { if (job?.status !== 'running') close(); }}>
      <div className="modal phone-import" role="dialog" aria-modal="true" aria-labelledby="phone-import-title">
        <header className="phone-import-header">
          <h2 id="phone-import-title">{copy.importFromPhone}</h2>
          <small>{copy.androidOnly}</small>
        </header>
        {!state?.devices.length || !target ? (
          <ConnectHelp state={state} copy={copy} onRetry={() => void refresh()} />
        ) : job ? (
          <div className="phone-import-progress">
            <p className="phone-hint">{interpolate(copy.saveToComputerFolder, { folder: job.directory })}</p>
            <ul className="phone-list">
              {job.items.map((item) => (
                <li key={item.itemId}>
                  <span className="phone-name">{item.name}</span>
                  <span className="phone-meta">{item.status === 'copying' && item.size ? `${Math.round((item.bytesDone / item.size) * 100)}%` : itemStatusText(item.status, copy)}</span>
                  {item.unsupported && <small className="phone-error">{copy.unsupported}</small>}
                  {item.errorCode && item.status === 'failed' && <small className="phone-error">{transferErrorText(item.errorCode, copy)}</small>}
                </li>
              ))}
            </ul>
            {stopped && job.status === 'cancelled' && <p className="phone-status" role="status">{copy.importCancelled}</p>}
            {stopped && job.status === 'finished' && !ready.length && !unsupported.length && <p className="phone-error" role="alert">{copy.importAllFailed}</p>}
            {stopped && missing.length > 0 && ready.length > 0 && <p className="phone-hint">{interpolate(copy.notImported, { names: missing.map((item) => item.name).join('、') })}</p>}
            {stopped && unsupported.length > 0 && !ready.length && (
              <div className="phone-hint phone-unsupported">
                <span>{copy.unsupportedOnly}</span>
                {unsupported.map((item) => <code key={item.itemId}>{item.localPath}</code>)}
              </div>
            )}
            {ready.length > 0 && !stopped && job.status === 'finished' && <p className="phone-status" role="status">{copy.importDone}</p>}
            {startError && <p className="phone-error" role="alert">{transferErrorText(startError, copy)}</p>}
            {acceptError && <p className="phone-error" role="alert">{copy.acceptFailed}</p>}
          </div>
        ) : (
          <div className="phone-import-browser">
            <DeviceFields state={state} target={target} copy={copy} onChange={(next) => { setTarget(next); setSelected(new Map()); setTrail([{ objectId: null, name: '' }]); }} />
            <div className="phone-toolbar">
              <div className="phone-tabs" role="tablist">
                <button type="button" role="tab" aria-selected={tab === 'recent'} className={tab === 'recent' ? 'is-active' : ''} onClick={() => setTab('recent')}>{copy.recent}</button>
                <button type="button" role="tab" aria-selected={tab === 'browse'} className={tab === 'browse' ? 'is-active' : ''} onClick={() => setTab('browse')}>{copy.browse}</button>
              </div>
              <div className="phone-view-toggle" role="group" aria-label={copy.viewMode}>
                <button type="button" aria-pressed={view === 'list'} className={view === 'list' ? 'is-active' : ''} onClick={() => setView('list')}>{copy.listView}</button>
                <button type="button" aria-pressed={view === 'cover'} className={view === 'cover' ? 'is-active' : ''} onClick={() => setView('cover')}>{copy.coverView}</button>
              </div>
            </div>
            {tab === 'browse' && (
              <nav className="phone-trail">
                {trail.length > 1 && <button className="secondary" type="button" onClick={() => setTrail((current) => current.slice(0, -1))}>{copy.up}</button>}
                <span>{trail.map((step) => step.name || copy.storageRoot).join(' / ')}</span>
              </nav>
            )}
            {listError ? <p className="phone-error" role="alert">{transferErrorText(listError, copy)}</p>
              : loading && !listing.videos.length && !listing.folders.length ? <p className="phone-status" role="status">{copy.scanning}</p> : (
                <PhoneVideoList
                  videos={listing.videos}
                  folders={listing.folders}
                  view={view}
                  selected={selected}
                  onToggle={toggle}
                  onOpenFolder={(folder) => setTrail((current) => [...current, { objectId: folder.objectId, name: folder.name }])}
                  images={images}
                  onWantedChange={setWanted}
                  copy={copy}
                />
              )}
            {loading && listing.videos.length > 0 && <p className="phone-hint" role="status">{copy.loadingMore}</p>}
            {listing.recent && !loading && <p className="phone-hint">{interpolate(copy.scannedScope, { count: listing.recent.scanned.length })}{listing.recent.truncated ? ` ${copy.truncated}` : ''}</p>}
            {!loading && truncatedFolders.length > 0 && (
              <div className="phone-truncated">
                {truncatedFolders.map((folder) => (
                  <button key={folder.folderId} className="secondary" type="button" onClick={() => {
                    setTab('browse');
                    setTrail([{ objectId: null, name: '' }, { objectId: folder.folderId, name: folder.path }]);
                  }}>{copy.browseFolder} · {folder.path}</button>
                ))}
              </div>
            )}
            {showSelected && selected.size > 0 && (
              <ul className="phone-list phone-selected-list" aria-label={copy.showSelected}>
                {[...selected.values()].map((video) => (
                  <li key={video.objectId}>
                    <span className="phone-name" title={`${video.folder}/${video.name}`}>{video.name}</span>
                    <span className="phone-meta">{video.folder}</span>
                    <button className="text-button" type="button" aria-label={interpolate(copy.removeSelected, { name: video.name })} onClick={() => toggle(video)}><Icon name="remove" size={16} /></button>
                  </li>
                ))}
              </ul>
            )}
            {startError && <p className="phone-error" role="alert">{transferErrorText(startError, copy)}</p>}
          </div>
        )}
        <footer className="phone-import-footer">
          {!job && target && (
            <div className="phone-summary">
              <strong>{interpolate(copy.selectedSummary, { count: selected.size, size: formatBytes(totalBytes) })}</strong>
              {selected.size > 0 && <button className="text-button" type="button" aria-expanded={showSelected} onClick={() => setShowSelected((value) => !value)}>{showSelected ? copy.hideSelected : copy.showSelected}</button>}
              {destination && <small>{interpolate(copy.saveToComputerFolder, { folder: destination })}</small>}
              <small>{copy.diskNote}</small>
            </div>
          )}
          <div className="phone-actions">
            {job?.status === 'running'
              ? <button className="secondary" type="button" onClick={() => api && void api.cancelImport(job.jobId)}>{copy.cancelCopy}</button>
              : <button className="secondary" type="button" onClick={close}>{copy.close}</button>}
            {!job && <button className="primary" type="button" disabled={!selected.size} onClick={() => void startImport()}>{copy.importAndEdit}</button>}
            {stopped && missing.length > 0 && api && (
              <button className="secondary" type="button" onClick={() => { setAcceptError(null); void api.retryFailedImports(job!.jobId).catch((error) => setStartError(errorCode(error))); }}>{copy.retryFailed}</button>
            )}
            {stopped && ready.length > 0 && (
              <button className="primary" type="button" onClick={() => void handOff(job!)}>{interpolate(copy.continueWithImported, { count: ready.length })}</button>
            )}
            {!stopped && acceptError && job && <button className="primary" type="button" onClick={() => void handOff(job)}>{copy.retry}</button>}
          </div>
        </footer>
      </div>
    </Modal>
  );
}

// ——— Saving exports to the phone ——————————————————————————————————————————————————

export type PhoneSendOutcome =
  | { kind: 'none' }
  /** Saving was chosen; the export is still running or its send is being queued. */
  | { kind: 'waiting' }
  | { kind: 'sending'; job: AndroidSendJob }
  /** No phone chosen, or the chosen phone is gone. */
  | { kind: 'needs_phone'; job: AndroidSendJob | null }
  | { kind: 'confirm'; job: AndroidSendJob }
  | { kind: 'saved'; job: AndroidSendJob }
  | { kind: 'incomplete'; job: AndroidSendJob }
  | { kind: 'stopped'; job: AndroidSendJob }
  | { kind: 'nothing' }
  | { kind: 'failed'; errorCode: string | null };

/** Where an export's phone save stands, from its request state and its send job. */
export function phoneSendOutcome(state: ExportSendState | undefined, job: AndroidSendJob | null): PhoneSendOutcome {
  if (!state) return { kind: 'none' };
  if (state.status === 'awaiting_choice') return { kind: 'needs_phone', job: null };
  if (state.status === 'nothing_to_send') return { kind: 'nothing' };
  if (state.status === 'failed') return { kind: 'failed', errorCode: state.errorCode };
  if (!job) return { kind: 'waiting' };
  switch (job.status) {
    case 'queued': case 'running': return { kind: 'sending', job };
    case 'waiting_for_device': return { kind: 'needs_phone', job };
    case 'awaiting_confirmation': return { kind: 'confirm', job };
    default: {
      const saved = job.items.filter((item) => item.status === 'saved').length;
      if (job.items.length > 0 && saved === job.items.length) return { kind: 'saved', job };
      if (job.status === 'cancelled' && !job.items.some((item) => item.status === 'failed' || item.status === 'needs_check')) return { kind: 'stopped', job };
      return { kind: 'incomplete', job };
    }
  }
}

/** True while the export's phone save is still under way and the output page may wait for it. */
export function phoneSendInProgress(outcome: PhoneSendOutcome): boolean {
  return outcome.kind === 'waiting' || outcome.kind === 'sending';
}

/** The phone save of one export task, and the label of its phone. */
export function useTaskPhoneSend(taskId: string | null): { outcome: PhoneSendOutcome; job: AndroidSendJob | null; device: string } {
  const { exportSends, sendJobs } = useAndroidTransfer();
  const state = taskId ? exportSends[taskId] : undefined;
  const job = state?.jobId ? sendJobs.find((candidate) => candidate.jobId === state.jobId) ?? null : null;
  return { outcome: phoneSendOutcome(state, job), job, device: job?.targetLabel ?? state?.targetLabel ?? '' };
}

/** "Saving to …" progress of a send job: one bar for the phone stage of an export. */
export function PhoneTransferProgress({ job, device, copy }: { job: AndroidSendJob; device: string; copy: Copy }) {
  const percent = phoneStagePercent(job.items);
  const { done, total } = phoneBytes(job.items);
  return (
    <div className="phone-transfer-progress" role="status">
      <div className="phone-transfer-heading">
        <strong>{interpolate(copy.sendingTo, { device: device || job.targetLabel })}</strong>
        {percent !== null && <span>{percent}%</span>}
      </div>
      {percent !== null && <div className="progress-track"><span style={{ width: `${percent}%` }} /></div>}
      <small>{total > 0 ? interpolate(copy.transferDetail, { done: formatBytes(done), total: formatBytes(total) }) : copy.exportedWaitingQueue}</small>
    </div>
  );
}

/**
 * The phone save of one export, shown inside the page that owns the export: progress, and every
 * action the user may need (choose or reconnect a phone, confirm, retry failed items, stop).
 */
export function PhoneSendStatus({ taskId, copy, compact = false }: { taskId: string | null; copy: Copy; compact?: boolean }) {
  const api = androidApi();
  const { available, refresh, sendExport, dismissExport, retargetJob } = useAndroidTransfer();
  const { outcome, job, device } = useTaskPhoneSend(taskId);
  const [picking, setPicking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  if (!available || !api || !taskId || outcome.kind === 'none') return null;
  const run = (action: Promise<unknown>) => { setActionError(null); void action.catch((error) => setActionError(errorCode(error))); };
  const pick = (target: PhoneTarget) => {
    setPicking(false);
    if (job && (job.status === 'waiting_for_device' || job.status === 'finished' || job.status === 'cancelled' || job.status === 'awaiting_confirmation')) run(retargetJob(job.jobId, target));
    else { dismissExport(taskId); void sendExport(taskId, target); }
  };
  const keepComputerOnly = () => {
    if (job && job.status !== 'finished' && job.status !== 'cancelled') run(api.cancelSend(job.jobId));
    else dismissExport(taskId);
  };
  const saved = job?.items.filter((item) => item.status === 'saved').length ?? 0;
  const total = job?.items.length ?? 0;
  let body: ReactNode = null;
  let actions: ReactNode = null;
  switch (outcome.kind) {
    case 'waiting':
      body = <span>{interpolate(copy.exportThenSend, { device: device || copy.device })}</span>;
      break;
    case 'sending':
      body = compact
        ? <span>{interpolate(copy.sendingTo, { device })} · {phoneStagePercent(outcome.job.items) ?? '…'}%</span>
        : <PhoneTransferProgress job={outcome.job} device={device} copy={copy} />;
      actions = <button className="secondary" type="button" onClick={() => run(api.cancelSend(outcome.job.jobId))}>{copy.stopSend}</button>;
      break;
    case 'needs_phone':
      body = <strong>{copy.phonePending}</strong>;
      actions = <>
        <button className="secondary" type="button" onClick={() => run(refresh())}>{copy.reconnect}</button>
        <button className="secondary" type="button" onClick={() => setPicking(true)}>{copy.choosePhone}</button>
        <button className="secondary" type="button" onClick={keepComputerOnly}>{copy.keepComputerOnly}</button>
      </>;
      break;
    case 'confirm':
      body = <span>{outcome.job.confirmation === 'warning' ? copy.warningPreviewFirst : copy.resumePrompt}</span>;
      actions = <>
        <button className="primary" type="button" onClick={() => run(api.confirmSend(outcome.job.jobId, outcome.job.confirmation === 'warning'))}>{outcome.job.confirmation === 'warning' ? copy.confirmSend : copy.resume}</button>
        <button className="secondary" type="button" onClick={() => run(api.cancelSend(outcome.job.jobId))}>{outcome.job.confirmation === 'warning' ? copy.skipSend : copy.discard}</button>
      </>;
      break;
    case 'saved':
      body = <span>{interpolate(copy.savedTo, { device })}{!compact && <small>{interpolate(copy.savedHint, { folder: outcome.job.folder })}</small>}</span>;
      break;
    case 'incomplete': {
      const failed = outcome.job.items.filter((item) => item.status === 'failed' || item.status === 'cancelled');
      const unconfirmed = outcome.job.items.filter((item) => item.status === 'needs_check');
      const reason = failed.find((item) => item.errorCode)?.errorCode ?? null;
      body = <span>
        <strong>{interpolate(copy.savedSome, { saved, total })}</strong>
        {failed.length > 0 && <small>{transferErrorText(reason, copy, outcome.job.folder)}</small>}
        {unconfirmed.length > 0 && <small>{interpolate(copy.needsCheck, { folder: `${outcome.job.storageLabel}/${outcome.job.folder}` })}</small>}
      </span>;
      actions = <>
        {failed.length > 0 && <button className="secondary" type="button" onClick={() => run(api.retryFailedSends(outcome.job.jobId, false))}>{copy.retryFailed}</button>}
        {unconfirmed.length > 0 && <button className="secondary" type="button" onClick={() => run(api.retryFailedSends(outcome.job.jobId, true))}>{copy.checkedResend}</button>}
      </>;
      break;
    }
    case 'stopped':
      body = <span>{saved ? interpolate(copy.savedSome, { saved, total }) : copy.sendStopped}</span>;
      actions = <button className="secondary" type="button" onClick={() => run(api.retryFailedSends(outcome.job.jobId, false))}>{copy.sendAgain}</button>;
      break;
    case 'nothing':
      body = <span>{copy.nothingToSend}</span>;
      break;
    case 'failed':
      body = <span>{transferErrorText(outcome.errorCode, copy)}</span>;
      actions = <button className="secondary" type="button" onClick={() => setPicking(true)}>{copy.choosePhone}</button>;
      break;
  }
  return (
    <div className={`phone-send-status ${compact ? 'is-compact' : ''} is-${outcome.kind}`} aria-live="polite">
      <div className="phone-send-body">{body}{actionError && <small className="phone-error" role="alert">{transferErrorText(actionError, copy)}</small>}</div>
      {actions && <div className="phone-send-actions">{actions}</div>}
      {picking && <PhoneTargetPicker copy={copy} onClose={() => setPicking(false)} onPick={pick} />}
    </div>
  );
}

function jobSummary(job: AndroidSendJob, copy: Copy): string {
  const total = job.items.length;
  const saved = job.items.filter((item) => item.status === 'saved').length;
  if (job.status === 'running' || job.status === 'queued') {
    const bytes = phoneBytes(job.items);
    return interpolate(copy.sending, { done: saved, total, percent: bytes.total ? Math.floor((bytes.done / bytes.total) * 100) : 0 });
  }
  if (job.status === 'waiting_for_device') return copy.waitingDevice;
  if (job.status === 'awaiting_confirmation') return job.confirmation === 'warning' ? copy.warningConfirm : copy.resumePrompt;
  return interpolate(copy.phoneRow, { done: saved, total });
}

/**
 * One line under the drop zone while phone saves are unfinished (e.g. left from the last run).
 * It expands in place; restored saves continue only after the user confirms.
 */
export function PendingPhoneSends({ copy }: { copy: Copy }) {
  const api = androidApi();
  const { available, sendJobs, retargetJob } = useAndroidTransfer();
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const pending = sendJobs.filter((job) => job.status !== 'finished' && job.status !== 'cancelled');
  if (!available || !api || !pending.length) return null;
  const count = pending.reduce((sum, job) => sum + job.items.filter((item) => item.status !== 'saved').length, 0);
  const run = (action: Promise<unknown>) => { setActionError(null); void action.catch((error) => setActionError(errorCode(error))); };
  return (
    <div className="phone-pending">
      <button className="text-button" type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span>{interpolate(copy.pendingSends, { count })}</span><span className="phone-pending-toggle">{open ? copy.hide : copy.view}</span>
      </button>
      {open && (
        <ul className="phone-pending-list">
          {pending.map((job) => (
            <li key={job.jobId}>
              <div><strong>{job.targetLabel}</strong><small>{jobSummary(job, copy)}</small></div>
              <div className="phone-send-actions">
                {job.status === 'awaiting_confirmation' && <button className="primary" type="button" onClick={() => run(api.confirmSend(job.jobId, job.confirmation === 'warning'))}>{job.confirmation === 'warning' ? copy.confirmSend : copy.resume}</button>}
                {job.status !== 'running' && <button className="secondary" type="button" onClick={() => setPicking(job.jobId)}>{copy.changePhone}</button>}
                <button className="secondary" type="button" onClick={() => run(api.cancelSend(job.jobId))}>{job.status === 'running' ? copy.stopSend : copy.discard}</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {actionError && <small className="phone-error" role="alert">{transferErrorText(actionError, copy)}</small>}
      {picking && <PhoneTargetPicker copy={copy} onClose={() => setPicking(null)} onPick={(target) => { const jobId = picking; setPicking(null); run(retargetJob(jobId, target)); }} />}
    </div>
  );
}

/** "Save to phone" on a finished export, for users who did not tick the option beforehand. */
export function SaveToPhoneButton({ taskId, copy }: { taskId: string; copy: Copy }) {
  const { available, sendExport } = useAndroidTransfer();
  const { outcome } = useTaskPhoneSend(taskId);
  const [picking, setPicking] = useState(false);
  if (!available) return null;
  return (
    <>
      <button className="secondary" type="button" disabled={phoneSendInProgress(outcome) || outcome.kind === 'confirm'} onClick={() => setPicking(true)}>{copy.saveToPhone}</button>
      {picking && <PhoneTargetPicker copy={copy} onClose={() => setPicking(false)} onPick={(target) => { setPicking(false); void sendExport(taskId, target); }} />}
    </>
  );
}
