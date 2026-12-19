import { useEffect, useState } from 'react';
import type { ExportResult } from '../shared/contracts';
import type { AndroidSendJob } from '../shared/android-transfer';
import { useTaskPhoneSend, type PhoneSendOutcome } from './AndroidTransfer';
import { interpolate, type Messages } from './i18n';

/** Splits a path into folder and file name; either separator, so Windows and macOS paths both work. */
function splitPath(value: string): { folder: string; file: string } {
  const index = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return index < 0 ? { folder: '', file: value } : { folder: value.slice(0, index + 1), file: value.slice(index + 1) };
}

/**
 * A full path that shortens in the middle on narrow windows: the folder is cut, the file name
 * always stays. Hover shows the whole path, and keyboard focus reads it.
 */
export function PathText({ value }: { value: string }) {
  const { folder, file } = splitPath(value);
  return (
    <span className="path-text" title={value} tabIndex={0} aria-label={value}>
      <span className="path-folder" aria-hidden="true">{folder}</span>
      <span className="path-file" aria-hidden="true">{file}</span>
    </span>
  );
}

function CopyButton({ text, copy }: { text: string; copy: Messages }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button className="text-button" type="button" onClick={() => void window.ttcut.copyText(text).then(() => setCopied(true), () => undefined)}>
      {copied ? copy.pathCopied : copy.copyPath}
    </button>
  );
}

function LocationRow({ label, children, actions }: { label: string; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="location-row">
      <span className="location-label">{label}</span>
      <div className="location-value">{children}</div>
      {actions && <div className="location-actions">{actions}</div>}
    </div>
  );
}

/** Several files under one folder: the folder and a count, expandable into every path. */
function PathGroup({ folder, paths, copy, actions }: { folder: string; paths: string[]; copy: Messages; actions?: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="location-group">
        <PathText value={folder} />
        <button className="text-button" type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {interpolate(copy.locationFileCount, { count: paths.length })} · {open ? copy.locationHide : copy.locationShow}
        </button>
        {actions}
      </div>
      {open && (
        <ul className="location-files">
          {paths.map((path) => <li key={path}><PathText value={path} /><CopyButton text={path} copy={copy} /></li>)}
        </ul>
      )}
    </>
  );
}

function commonFolder(paths: string[]): string {
  const folders = paths.map((path) => splitPath(path).folder);
  return folders.every((folder) => folder === folders[0]) ? folders[0] ?? '' : '';
}

/** The phone location of saved videos: phone and storage names, then the folder on the phone. */
function phonePaths(job: AndroidSendJob): string[] {
  return job.items.filter((item) => item.status === 'saved' && item.remotePath)
    .map((item) => `${job.targetLabel} / ${job.storageLabel} / ${item.remotePath}`);
}

function phoneStatusText(outcome: PhoneSendOutcome, copy: Messages): string | null {
  switch (outcome.kind) {
    case 'waiting': case 'sending': return copy.phoneOutputSending;
    case 'needs_phone': case 'confirm': return copy.phoneOutputPending;
    case 'incomplete': case 'stopped': case 'failed': return copy.phoneOutputFailed;
    default: return null;
  }
}

/**
 * Where the export put its files: the computer output, the copy on the phone (only once the
 * phone confirmed it) and the original on this computer. Paths come from the export result, the
 * send job and the recorded source, never from names guessed in the renderer.
 */
export function OutputLocations({ result, sourcePath, analysisId, copy, hideVideoReveal = false }: {
  result: ExportResult;
  hideVideoReveal?: boolean;
  sourcePath: string | null;
  analysisId: string | null;
  copy: Messages;
}) {
  const { outcome, job } = useTaskPhoneSend(result.taskId);
  const custom = result.kind === 'custom-artifacts';
  const videoPaths = custom ? [...result.rallyVideos].sort((left, right) => left.rallyIndex - right.rallyIndex).map((video) => video.outputPath) : [result.outputPath];
  const savedOnPhone = job ? phonePaths(job) : [];
  const phoneStatus = phoneStatusText(outcome, copy);
  const showPhone = videoPaths.length > 0 && (savedOnPhone.length > 0 || phoneStatus !== null);
  const reveal = (path: string) => void window.ttcut.revealOutput(path);
  return (
    <div className="card output-locations">
      {videoPaths.length === 1 && (
        <LocationRow label={copy.computerOutput} actions={<>{(!hideVideoReveal || custom) && <button className="text-button" type="button" onClick={() => reveal(videoPaths[0]!)}>{copy.revealPath}</button>}<CopyButton text={videoPaths[0]!} copy={copy} /></>}>
          <PathText value={videoPaths[0]!} />
        </LocationRow>
      )}
      {videoPaths.length > 1 && (
        <LocationRow label={copy.computerOutput}>
          <PathGroup folder={custom ? result.outputDirectory : commonFolder(videoPaths)} paths={videoPaths} copy={copy}
            actions={!hideVideoReveal && <button className="text-button" type="button" onClick={() => void window.ttcut.openOutputDirectory(custom ? result.outputDirectory : commonFolder(videoPaths))}>{copy.revealPath}</button>} />
        </LocationRow>
      )}
      {custom && result.premiereXml && (
        <LocationRow label={copy.exportPremiereXml} actions={<><button className="text-button" type="button" onClick={() => reveal(result.premiereXml!.outputPath)}>{copy.revealPath}</button><CopyButton text={result.premiereXml.outputPath} copy={copy} /></>}>
          <PathText value={result.premiereXml.outputPath} />
        </LocationRow>
      )}
      {showPhone && (
        <LocationRow label={copy.phoneOutput} actions={savedOnPhone.length === 1 ? <CopyButton text={savedOnPhone[0]!} copy={copy} /> : undefined}>
          {savedOnPhone.length === 1 && <PathText value={savedOnPhone[0]!} />}
          {savedOnPhone.length > 1 && <PathGroup folder={`${job!.targetLabel} / ${job!.storageLabel} / ${job!.folder}`} paths={savedOnPhone} copy={copy} />}
          {phoneStatus && <small className="location-status">{phoneStatus}</small>}
        </LocationRow>
      )}
      {sourcePath && (
        <LocationRow label={copy.computerSource} actions={<><button className="text-button" type="button" onClick={() => void (analysisId ? window.ttcut.revealSource(analysisId) : window.ttcut.revealOutput(sourcePath))}>{copy.revealPath}</button><CopyButton text={sourcePath} copy={copy} /></>}>
          <PathText value={sourcePath} />
        </LocationRow>
      )}
    </div>
  );
}
