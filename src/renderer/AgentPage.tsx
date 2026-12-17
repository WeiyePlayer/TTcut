import { useEffect, useRef, useState } from 'react';
import { availableAgentPrompts, pickAgentPrompts, type AgentPrompt } from '../domain/agent-prompts';
import type { AgentStatus } from '../shared/agent';
import { interpolate, type Language, type Messages } from './i18n';
import { MatchReview } from './MatchReview';

const LAST_GROUP_KEY = 'ttcut.agent.prompt-group';
const STATUS_POLL_MS = 3000;
const COPIED_MS = 2000;

/** The current group lives for this run of TTcut: switching pages keeps it, a cold start changes it. */
let currentGroup: { features: string; ids: string[] } | null = null;

function storedGroup(): string[] {
  try {
    const value = JSON.parse(window.localStorage.getItem(LAST_GROUP_KEY) ?? '[]') as unknown;
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function rememberGroup(features: string, group: AgentPrompt[]): string[] {
  const ids = group.map((prompt) => prompt.id);
  currentGroup = { features, ids };
  try {
    window.localStorage.setItem(LAST_GROUP_KEY, JSON.stringify(ids));
  } catch { /* Rotation still works for this run. */ }
  return ids;
}

/** Test hook: forget this run's group, as a cold start would. */
export function resetAgentPromptGroup(): void {
  currentGroup = null;
}

function selectContents(element: HTMLElement | null): void {
  if (!element) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function CopyButton({ text, target, t }: { text: string; target: React.RefObject<HTMLElement | null>; t: Messages['agent'] }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = window.setTimeout(() => setState('idle'), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [state]);
  const copy = async () => {
    try {
      await window.ttcut.copyText(text);
      setState('copied');
    } catch {
      selectContents(target.current);
      setState('failed');
    }
  };
  return <>
    <button type="button" className="secondary agent-copy" onClick={() => void copy()}>{state === 'copied' ? t.copied : t.copy}</button>
    {state === 'failed' && <span className="agent-copy-failed" role="alert">{t.copyFailed}</span>}
  </>;
}

function PromptRow({ text, t }: { text: string; t: Messages['agent'] }) {
  const ref = useRef<HTMLParagraphElement>(null);
  return <li className="agent-prompt">
    <p ref={ref}>{text}</p>
    <CopyButton text={text} target={ref} t={t} />
  </li>;
}

export function AgentPage({ language, translations }: { language: Language; translations: Messages }) {
  const t = translations.agent;
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [groupIds, setGroupIds] = useState<string[]>(() => currentGroup?.ids ?? []);
  const setupRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    let active = true;
    const load = () => {
      void window.ttcut.getAgentStatus().then((value) => { if (active) setStatus(value); }).catch(() => undefined);
    };
    load();
    const timer = window.setInterval(load, STATUS_POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const features = status?.available_features ?? [];
  const featureKey = [...features].sort().join(',');
  const pool = status ? availableAgentPrompts(new Set(features)) : [];
  const loaded = status !== null;
  useEffect(() => {
    if (!loaded) return;
    // A new group when this run has none yet, or when what TTcut can do has changed.
    if (currentGroup && currentGroup.features === featureKey) {
      setGroupIds(currentGroup.ids);
      return;
    }
    setGroupIds(rememberGroup(featureKey, pickAgentPrompts(pool, storedGroup())));
    // `pool` follows from featureKey.
  }, [loaded, featureKey]);
  const shuffle = () => setGroupIds(rememberGroup(featureKey, pickAgentPrompts(pool, groupIds)));
  const group = groupIds.map((id) => pool.find((prompt) => prompt.id === id)).filter((prompt): prompt is AgentPrompt => Boolean(prompt));

  const setupText = status?.setup_path ? interpolate(t.setupPrompt, { path: status.setup_path }) : null;
  const lastCall = status?.last_call ?? null;
  const callTime = lastCall ? new Date(lastCall.at).toLocaleString(language) : '';

  return <section className="page agent-page">
    <div className="page-heading"><h1>{t.title}</h1><p>{t.description}</p></div>
    <div className="agent-grid">
      <article className="card agent-card">
        <h2>{t.setupTitle}</h2>
        <p className="agent-detail">{t.setupDetail}</p>
        {status?.endpoint === 'unavailable' && <div className="notice" role="alert"><span>{t.endpointUnavailable}</span></div>}
        {status && !setupText && <div className="notice" role="alert"><span>{t.setupUnavailable}</span></div>}
        {setupText && <div className="agent-setup">
          <p ref={setupRef} className="agent-setup-text">{setupText}</p>
          <CopyButton text={setupText} target={setupRef} t={t} />
        </div>}
        <div className={`agent-verification ${lastCall ? 'verified' : ''}`} role="status">
          <strong>{lastCall ? t.verified : t.notVerified}</strong>
          <span>{lastCall ? interpolate(t.verifiedDetail, { time: callTime, command: lastCall.command }) : t.notVerifiedDetail}</span>
        </div>
      </article>
      <article className="card agent-card">
        <div className="agent-card-heading">
          <div><h2>{t.tryTitle}</h2><p className="agent-detail">{t.tryDetail}</p></div>
          <button type="button" className="secondary" disabled={pool.length <= group.length} onClick={shuffle}>{t.shuffle}</button>
        </div>
        {status && !features.includes('jobs') && <p className="agent-detail">{t.tryLimited}</p>}
        <ul className="agent-prompts">
          {group.map((prompt) => <PromptRow key={prompt.id} text={language === 'zh-CN' ? prompt.zh : prompt.en} t={t} />)}
        </ul>
      </article>
      {features.includes('player_scoring') && <MatchReview t={t} />}
    </div>
  </section>;
}
