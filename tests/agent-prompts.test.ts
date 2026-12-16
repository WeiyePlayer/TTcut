import { describe, expect, it } from 'vitest';
import { AGENT_PROMPTS, availableAgentPrompts, pickAgentPrompts, type AgentPrompt } from '../src/domain/agent-prompts';

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

describe('Agent prompt library', () => {
  it('has unique ids and text in both languages', () => {
    expect(new Set(AGENT_PROMPTS.map((prompt) => prompt.id)).size).toBe(AGENT_PROMPTS.length);
    for (const prompt of AGENT_PROMPTS) {
      expect(prompt.zh.trim()).not.toBe('');
      expect(prompt.en.trim()).not.toBe('');
    }
  });

  it('only offers what the CLI can do now, with at least two groups once jobs are available', () => {
    expect(availableAgentPrompts(new Set()).every((prompt) => prompt.requires === null)).toBe(true);
    const withJobs = availableAgentPrompts(new Set(['jobs']));
    expect(withJobs.length).toBeGreaterThanOrEqual(6);
    // Every prompt needs a feature the CLI reports as its own; phone prompts wait for phone jobs.
    expect(new Set(AGENT_PROMPTS.map((prompt) => prompt.requires))).toEqual(new Set(['jobs', 'export_plans', 'player_scoring', 'scoreboard_export', 'calibration', null]));
  });

  it('never uses merge with a bounce count the merged output refuses', () => {
    for (const prompt of AGENT_PROMPTS.filter((item) => item.category === 'merge')) {
      const count = /超过 (\d+) 板/.exec(prompt.zh)?.[1];
      if (count) expect(['3', '5', '7']).toContain(count);
      expect(prompt.zh).not.toMatch(/至少 \d+ 板/);
    }
  });
});

describe('pickAgentPrompts', () => {
  const pool = availableAgentPrompts(new Set(['jobs']));

  it('picks three prompts from different categories', () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const group = pickAgentPrompts(pool, [], seeded(seed));
      expect(group).toHaveLength(3);
      expect(new Set(group.map((prompt) => prompt.category)).size).toBe(3);
    }
  });

  it('avoids the previous group when the pool is large enough', () => {
    let previous: string[] = [];
    for (let seed = 1; seed <= 50; seed += 1) {
      const group = pickAgentPrompts(pool, previous, seeded(seed)).map((prompt) => prompt.id);
      expect(group.filter((id) => previous.includes(id))).toEqual([]);
      previous = group;
    }
  });

  it('never repeats the exact group from a small pool', () => {
    const small: AgentPrompt[] = AGENT_PROMPTS.slice(0, 4);
    const previous = small.slice(0, 3).map((prompt) => prompt.id);
    for (let seed = 1; seed <= 50; seed += 1) {
      const group = pickAgentPrompts(small, previous, seeded(seed)).map((prompt) => prompt.id);
      expect(group).toHaveLength(3);
      expect(new Set(group)).not.toEqual(new Set(previous));
    }
  });

  it('shows the whole pool when it is no larger than a group', () => {
    const tiny = availableAgentPrompts(new Set());
    expect(pickAgentPrompts(tiny, tiny.map((prompt) => prompt.id))).toEqual(tiny);
  });
});
