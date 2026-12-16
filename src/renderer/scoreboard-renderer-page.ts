import { scoreboardName } from '../domain/scoreboard';
import type { ScoreboardRenderRequest } from '../shared/api';
import { renderScoreboardImage } from './scoreboard-canvas';

/**
 * The hidden window TTcut opens to draw scoreboards for an export that has
 * no desktop page behind it (the CLI). The same canvas and fonts as the
 * desktop export, so real names appear rather than A and B.
 */
export function serveScoreboardRenders(): void {
  window.ttcut.serveScoreboardRenders?.(async (request: ScoreboardRenderRequest) => {
    if (document.fonts) {
      const text = request.items.map((item) => `${scoreboardName(item.position.left_name, 'A')}${scoreboardName(item.position.right_name, 'B')}`).join('');
      await document.fonts.load('800 24px "Noto Sans SC Variable"', `${text}0123456789`);
    }
    return request.items.map((item) => renderScoreboardImage(item.video_width, item.video_height, item.position, item.score));
  });
}
