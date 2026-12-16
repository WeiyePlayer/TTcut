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
