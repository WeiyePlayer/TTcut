import { describe, expect, it } from 'vitest';
import { exportStagePercent, phoneBytes, phoneStagePercent } from '../src/domain/phone-send-progress';

const item = (size: number, bytesDone: number, status = 'sending') => ({ size, bytesDone, status });

describe('combined export and phone progress', () => {
  it('fills 0–80 % with the computer export', () => {
    expect(exportStagePercent(0)).toBe(0);
    expect(exportStagePercent(50)).toBe(40);
    expect(exportStagePercent(99.9)).toBe(79);
    expect(exportStagePercent(100)).toBe(80);
    expect(exportStagePercent(Number.NaN)).toBe(0);
    expect(exportStagePercent(140)).toBe(80);
  });

  it('fills 80–99 % with the transfer, rounded down, and reaches 100 % only when all are saved', () => {
    expect(phoneStagePercent([item(1000, 0)])).toBe(80);
    expect(phoneStagePercent([item(1000, 600)])).toBe(92);
    expect(phoneStagePercent([item(1000, 999)])).toBe(99);
    expect(phoneStagePercent([item(1000, 1000, 'verifying')])).toBe(99);
    expect(phoneStagePercent([item(1000, 1000, 'saved')])).toBe(100);
  });

  it('counts saved items in full and ignores out-of-range byte counts', () => {
    expect(phoneBytes([item(1000, 0, 'saved'), item(1000, 5000), item(1000, -3)])).toEqual({ done: 2000, total: 3000 });
    expect(phoneStagePercent([item(1000, 0, 'saved'), item(1000, 0, 'failed')])).toBe(90);
  });

  it('shows no percentage without a reliable total size', () => {
    expect(phoneStagePercent([])).toBeNull();
    expect(phoneStagePercent([item(0, 0)])).toBeNull();
  });
});
