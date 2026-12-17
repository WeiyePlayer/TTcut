/**
 * "Try saying" examples on the Agent page. Each one only appears when TTcut can
 * actually do it through the CLI, named by the capability feature it needs.
 */
export type AgentPromptCategory = 'merge' | 'bounces' | 'all_rallies' | 'analyze' | 'settings' | 'folders' | 'jobs' | 'custom_reel' | 'players' | 'scores' | 'phone' | 'setup';

export type AgentPrompt = {
  id: string;
  category: AgentPromptCategory;
  /** Capability feature that must be `available`; null for prompts that only read TTcut's state. */
  requires: string | null;
  zh: string;
  en: string;
};

export const AGENT_PROMPTS: readonly AgentPrompt[] = [
  { id: 'merge-5', category: 'merge', requires: 'jobs',
    zh: '把这个文件夹里超过 5 板的回合剪出来，合成一个视频。',
    en: 'Cut the rallies with more than 5 bounces from this folder into one video.' },
  { id: 'merge-all', category: 'merge', requires: 'jobs',
    zh: '把这三场比赛的所有回合剪好，合并成一个视频。',
    en: 'Cut every rally from these three matches and merge them into one video.' },
  { id: 'bounces-8', category: 'bounces', requires: 'jobs',
    zh: '把这个文件夹里至少 8 板的回合各自剪成精彩集锦。',
    en: 'Make a highlight video of the rallies with at least 8 bounces for each video in this folder.' },
  { id: 'bounces-10', category: 'bounces', requires: 'jobs',
    zh: '把这几个视频里超过 10 板的多拍回合剪出来。',
    en: 'Cut the long rallies with more than 10 bounces from these videos.' },
  { id: 'all-rallies', category: 'all_rallies', requires: 'jobs',
    zh: '把这场比赛的所有回合剪出来，去掉捡球的时间。',
    en: 'Cut every rally from this match and drop the time spent picking up balls.' },
  { id: 'all-fast', category: 'all_rallies', requires: 'jobs',
    zh: '用快速模式把这个文件夹的视频都剪成所有回合。',
    en: 'Use fast mode to cut every video in this folder down to its rallies.' },
  { id: 'analyze-count', category: 'analyze', requires: 'jobs',
    zh: '先只分析这些视频，告诉我每个视频有几个回合，暂时不要导出。',
    en: 'Just analyse these videos and tell me how many rallies each has; do not export yet.' },
  { id: 'settings-roll', category: 'settings', requires: 'jobs',
    zh: '剪出这个视频的精彩回合，每个回合前面多留 5 秒。',
    en: 'Cut the highlights of this video and keep 5 extra seconds before each rally.' },
  { id: 'folders-recursive', category: 'folders', requires: 'jobs',
    zh: '把这个文件夹和子文件夹里的比赛视频都剪出精彩回合。',
    en: 'Cut the highlights from every match video in this folder and its subfolders.' },
  { id: 'jobs-retry', category: 'jobs', requires: 'jobs',
    zh: '看看刚才的剪辑任务进行到哪了，失败的帮我重试。',
    en: 'Check how the last cutting job is going and retry anything that failed.' },
  { id: 'reel-longest', category: 'custom_reel', requires: 'export_plans',
    zh: '把这几个视频里最长的 5 个回合挑出来，从长到短排成一个集锦。',
    en: 'Pick the 5 longest rallies from these videos and put them in one reel, longest first.' },
  { id: 'reel-best', category: 'custom_reel', requires: 'export_plans',
    zh: '从刚才分析的视频里，每个挑板数最多的一个回合，合成一个视频。',
    en: 'From the videos just analysed, take the rally with the most bounces from each and merge them into one video.' },
  { id: 'player-wins', category: 'players', requires: 'player_scoring',
    zh: '我是穿黄色球衣的人，帮我剪出赢球的回合。',
    en: "I'm the one in the yellow shirt. Cut the rallies I won." },
  { id: 'player-wins-8', category: 'players', requires: 'scoreboard_export',
    zh: '我是黄衣服，蓝衣服的是老王。只留我赢的、超过 8 板的球，按原来的比分加上记分牌，合成一个视频。',
    en: "I'm in yellow and Lao Wang is in blue. Keep only the points I won with more than 8 bounces, add a scoreboard with the real score, and merge them into one video." },
  { id: 'score-from', category: 'scores', requires: 'scoreboard_export',
    zh: '这场从第二局 6 比 4 开始，给我加上记分牌。',
    en: 'This match starts in the second game at 6–4. Add a scoreboard.' },
  { id: 'calibrate-failed', category: 'jobs', requires: 'calibration',
    zh: '刚才有视频没识别到球桌，你看一下画面帮我标出四个角，再继续剪。',
    en: 'Some videos could not find the table. Look at the frames, mark the four corners for me and carry on cutting.' },
  { id: 'phone-today', category: 'phone', requires: 'phone_transfer_jobs',
    zh: '把手机里今天拍摄的乒乓球视频剪辑出精彩回合。',
    en: 'Cut the highlights from the table tennis videos I shot on my phone today.' },
  { id: 'phone-merge', category: 'phone', requires: 'phone_transfer_jobs',
    zh: '把手机里昨天拍的比赛视频导到电脑，所有回合合成一个视频，只存电脑就行。',
    en: "Copy yesterday's match videos from my phone, merge all the rallies into one video, and keep it on the computer only." },
  { id: 'setup-check', category: 'setup', requires: null,
    zh: 'TTcut 现在能帮我做什么？检查一下是否都准备好了。',
    en: 'What can TTcut do for me right now? Check that everything is ready.' },
];

export function availableAgentPrompts(features: ReadonlySet<string>, library: readonly AgentPrompt[] = AGENT_PROMPTS): AgentPrompt[] {
  return library.filter((prompt) => prompt.requires === null || features.has(prompt.requires));
}

function shuffled<T>(values: readonly T[], random: () => number): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

/**
 * Picks a group of prompts from different categories, avoiding the previous
 * group when the pool is large enough, and never repeating it exactly when
 * any other group exists.
 */
export function pickAgentPrompts(
  pool: readonly AgentPrompt[],
  previousIds: readonly string[],
  random: () => number = Math.random,
  size = 3,
): AgentPrompt[] {
  if (pool.length <= size) return [...pool];
  const pick = (candidates: readonly AgentPrompt[]): AgentPrompt[] => {
    const order = shuffled(candidates, random);
    const chosen: AgentPrompt[] = [];
    for (const prompt of order) {
      if (chosen.length < size && !chosen.some((item) => item.category === prompt.category)) chosen.push(prompt);
    }
    for (const prompt of order) if (chosen.length < size && !chosen.includes(prompt)) chosen.push(prompt);
    return chosen;
  };
  const fresh = pool.filter((prompt) => !previousIds.includes(prompt.id));
  if (fresh.length >= size) return pick(fresh);
  // A small pool: some repeats are unavoidable, the same group is not.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const group = pick(pool);
    if (!sameSet(group.map((prompt) => prompt.id), previousIds)) return group;
  }
  const kept = pool.filter((prompt) => previousIds.includes(prompt.id)).slice(0, size - Math.min(fresh.length, size));
  return [...fresh.slice(0, size), ...kept].slice(0, size);
}
