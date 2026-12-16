import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Match } from '../domain/match-scoring';

export class MatchRevisionConflict extends Error {
  constructor(readonly currentRevision: number) {
    super('MATCH_REVISION_CONFLICT');
  }
}

/**
 * Matches the CLI scores, one JSON file each. Writes go through one queue
 * and replace the file atomically; an update names the revision it was
 * made from and is refused if someone saved in between.
 */
export class MatchStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(match: Match) => void>();

  constructor(private readonly root: string) {}

  private file(matchId: string): string {
    if (!/^match_[a-z0-9-]+$/.test(matchId)) throw new Error('MATCH_NOT_FOUND');
    return path.join(this.root, `${matchId}.json`);
  }

  /** Called after each saved change, for work that waits on a review. */
  onChange(listener: (match: Match) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async open(matchId: string): Promise<Match> {
    const text = await readFile(this.file(matchId), 'utf8').catch(() => null);
    if (text === null) throw new Error('MATCH_NOT_FOUND');
    const match = JSON.parse(text) as Match;
    if (match.schema_version !== 1 || match.match_id !== matchId) throw new Error('MATCH_NOT_FOUND');
    return match;
  }

  async list(): Promise<Match[]> {
    const names = (await readdir(this.root).catch(() => [] as string[])).filter((name) => /^match_[a-z0-9-]+\.json$/.test(name));
    const matches = await Promise.all(names.map((name) => this.open(name.slice(0, -5)).catch(() => null)));
    return matches.filter((match): match is Match => match !== null).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  private async write(match: Match): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const target = this.file(match.match_id);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(match, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, target);
  }

  create(match: Match): Promise<Match> {
    return this.serial(async () => {
      await this.write(match);
      this.listeners.forEach((listener) => listener(match));
      return match;
    });
  }

  /** Replaces the match made from `expectedRevision` with what `change` returns. */
  update<T extends { match: Match }>(matchId: string, expectedRevision: number, change: (current: Match) => T): Promise<T> {
    return this.serial(async () => {
      const current = await this.open(matchId);
      if (current.revision !== expectedRevision) throw new MatchRevisionConflict(current.revision);
      const result = change(current);
      await this.write(result.match);
      this.listeners.forEach((listener) => listener(result.match));
      return result;
    });
  }

  remove(matchId: string): Promise<void> {
    return this.serial(() => rm(this.file(matchId), { force: true }));
  }
}
