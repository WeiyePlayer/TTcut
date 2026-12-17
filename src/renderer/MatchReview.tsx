import { useEffect, useState } from 'react';
import type { MatchReviewSummary } from '../shared/agent';
import { interpolate, type Messages } from './i18n';

const REVIEW_POLL_MS = 5000;

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}

/**
 * Points an agent could not decide, or that disagree with a known score, for
 * the user to settle. A decision is the user's and no agent overrides it;
 * exports waiting for it continue by themselves.
 */
export function MatchReview({ t }: { t: Messages['agent'] }) {
  const [matches, setMatches] = useState<MatchReviewSummary[] | null>(null);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [frame, setFrame] = useState<{ key: string; url: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = () => window.ttcut.listMatchReviews?.().then(setMatches).catch(() => setMatches([]));
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { void load(); }, REVIEW_POLL_MS);
    return () => window.clearInterval(timer);
  }, []);

  const match = matches?.find((candidate) => candidate.items.some((item) => !skipped.includes(`${candidate.match_id}/${item.point_id}`))) ?? null;
  const item = match?.items.find((candidate) => !skipped.includes(`${match.match_id}/${candidate.point_id}`)) ?? null;
  const key = match && item ? `${match.match_id}/${item.point_id}` : null;
  useEffect(() => {
    if (!match || !item || !key) return;
    let active = true;
    setFrame({ key, url: null });
    window.ttcut.matchPointFrame(match.match_id, item.point_id)
      .then((url) => { if (active) setFrame({ key, url }); })
      .catch(() => { if (active) setFrame({ key, url: '' }); });
    return () => { active = false; };
  }, [key]);

  const decide = async (decision: 'left' | 'right' | 'let' | 'not_a_point') => {
    if (!match || !item) return;
    setBusy(true);
    setNotice(null);
    try {
      await window.ttcut.decideMatchPoint({ match_id: match.match_id, revision: match.revision, point_id: item.point_id, decision });
    } catch {
      // Changed meanwhile, by an agent or another decision: show the match as it is now.
      setNotice(t.reviewChanged);
    } finally {
      await load();
      setBusy(false);
    }
  };

  const total = matches?.reduce((sum, candidate) => sum + candidate.items.length, 0) ?? 0;
  const reason = item ? { winner_unknown: t.reviewUnknown, score_conflict: t.reviewConflict, after_match_end: t.reviewAfterEnd }[item.reason] : '';
  return <article className="card agent-card match-review">
    <div className="agent-card-heading">
      <div><h2>{t.reviewTitle}</h2><p className="agent-detail">{t.reviewDetail}</p></div>
      {total > 0 && <span className="match-review-count">{interpolate(t.reviewRemaining, { count: total })}</span>}
    </div>
    {notice && <div className="notice" role="status"><span>{notice}</span></div>}
    {matches !== null && !item && <p className="agent-detail">{total > 0 ? t.reviewAllSkipped : t.reviewEmpty}</p>}
    {match && item && <div className="match-review-item">
      <div className="match-review-frame">
        {frame?.key === key && frame.url ? <img src={frame.url} alt={t.reviewFrameAlt} />
          : <span>{frame?.key === key && frame.url === '' ? t.reviewFrameUnavailable : ''}</span>}
      </div>
      <div className="match-review-body">
        <strong>{match.title ?? `${match.players.left} – ${match.players.right}`}</strong>
        <p>{interpolate(t.reviewPoint, { number: item.number })} · {item.video_name ?? ''} {clock(item.start_seconds)}–{clock(item.end_seconds)}</p>
        <p className="match-review-reason">{reason}</p>
        <p className="agent-detail">{item.winner ? interpolate(t.reviewSuggestion, { name: match.players[item.winner] }) : t.reviewNoSuggestion}{item.note ? ` · ${item.note}` : ''}</p>
        <div className="match-review-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => void decide('left')}>{interpolate(t.reviewWon, { name: match.players.left })}</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void decide('right')}>{interpolate(t.reviewWon, { name: match.players.right })}</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => void decide('let')}>{t.reviewLet}</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => void decide('not_a_point')}>{t.reviewNotAPoint}</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setSkipped((current) => [...current, key!])}>{t.reviewSkip}</button>
        </div>
      </div>
    </div>}
  </article>;
}
