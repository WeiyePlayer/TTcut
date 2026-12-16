/** What the Agent page shows: where an agent reads its setup, and proof that one has called TTcut. */
export type AgentStatus = {
  /** Whether this TTcut accepts `ttcut` commands right now. */
  endpoint: 'ready' | 'unavailable';
  /** The setup instructions an agent is asked to read; null when they could not be written. */
  setup_path: string | null;
  /** The last successful command from outside this window, kept across restarts. */
  last_call: { at: string; command: string } | null;
  /** Capability features an agent can use through the CLI right now, such as `jobs`. */
  available_features: string[];
};

/** A match with points waiting for the user, as the Agent page's review list shows it. */
export type MatchReviewSummary = {
  match_id: string;
  revision: number;
  title: string | null;
  players: { left: string; right: string };
  items: Array<{
    point_id: string;
    number: number;
    reason: 'winner_unknown' | 'score_conflict' | 'after_match_end';
    video_name: string | null;
    start_seconds: number;
    end_seconds: number;
    /** The agent's suggestion, if it made one. */
    winner: 'left' | 'right' | null;
    note: string | null;
  }>;
};

/** The user's decision on one point. */
export type MatchPointDecision = {
  match_id: string;
  revision: number;
  point_id: string;
  decision: 'left' | 'right' | 'let' | 'not_a_point';
};
