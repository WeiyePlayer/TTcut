import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchReview } from '../src/renderer/MatchReview';
import { messages } from '../src/renderer/i18n';
import type { MatchReviewSummary } from '../src/shared/agent';

let reviews: MatchReviewSummary[];
let decide: ReturnType<typeof vi.fn>;

function summary(revision: number, points: number[]): MatchReviewSummary {
  return {
    match_id: 'match_1', revision, title: '周六对老王', players: { left: '我', right: '老王' },
    items: points.map((number) => ({
      point_id: `p${number}`, number, reason: 'winner_unknown', video_name: '第一局.mp4',
      start_seconds: 70 + number, end_seconds: 75 + number, winner: number === 6 ? 'right' : null, note: number === 6 ? '最后一板出界' : null,
    })),
  };
}

describe('MatchReview', () => {
  beforeEach(() => {
    reviews = [summary(4, [6, 9])];
    decide = vi.fn(async () => {
      reviews = [summary(5, [9])];
      return { revision: 5 };
    });
    Object.defineProperty(window, 'ttcut', {
      configurable: true,
      value: {
        listMatchReviews: vi.fn(async () => reviews),
        decideMatchPoint: decide,
        matchPointFrame: vi.fn(async (_match: string, point: string) => `ttcut-media://frame-${point}`),
      },
    });
  });
  afterEach(cleanup);

  it('shows one point with its frame and the agent call, and records the user decision on that revision', async () => {
    render(<MatchReview t={messages('zh-CN').agent} />);
    expect(await screen.findByText('待复核 2 球')).toBeInTheDocument();
    expect(screen.getByText(/第 6 球 · 第一局.mp4 01:16–01:21/)).toBeInTheDocument();
    expect(screen.getByText('Agent 判断：老王 得分 · 最后一板出界')).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: '这一球结束时的画面' })).toHaveAttribute('src', 'ttcut-media://frame-p6');
    fireEvent.click(screen.getByRole('button', { name: '我 得分' }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith({ match_id: 'match_1', revision: 4, point_id: 'p6', decision: 'left' }));
    expect(await screen.findByText(/第 9 球/)).toBeInTheDocument();
    expect(screen.getByText('Agent 没有判断')).toBeInTheDocument();
  });

  it('excludes the current rally from scoring and editing, then moves directly to the next', async () => {
    render(<MatchReview t={messages('zh-CN').agent} />);
    fireEvent.click(await screen.findByRole('button', { name: '跳过并移除' }));
    expect(decide).toHaveBeenCalledWith({ match_id: 'match_1', revision: 4, point_id: 'p6', decision: 'not_a_point' });
    expect(await screen.findByText(/第 9 球/)).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(3);
  });

  it('reloads when the match changed meanwhile', async () => {
    decide.mockRejectedValueOnce(new Error('MATCH_REVISION_CONFLICT'));
    render(<MatchReview t={messages('zh-CN').agent} />);
    fireEvent.click(await screen.findByRole('button', { name: '跳过并移除' }));
    expect(await screen.findByText(/比赛刚被更新/)).toBeInTheDocument();
  });

  it('says so when nothing needs review', async () => {
    reviews = [];
    render(<MatchReview t={messages('en').agent} />);
    expect(await screen.findByText('No points need review.')).toBeInTheDocument();
  });
});
