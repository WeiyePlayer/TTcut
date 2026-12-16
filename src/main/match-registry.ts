import path from 'node:path';
import { app } from 'electron';
import { MatchStore } from './matches';

let store: MatchStore | null = null;

/** The profile's scored matches, shared by the CLI and exports. */
export function getMatchStore(): MatchStore {
  store ??= new MatchStore(path.join(app.getPath('userData'), 'matches'));
  return store;
}
