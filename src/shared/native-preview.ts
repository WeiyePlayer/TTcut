import { z } from 'zod';

export const previewBoundsSchema = z.object({
  x: z.number().finite().min(-20000).max(20000), y: z.number().finite().min(-20000).max(20000),
  width: z.number().finite().min(0).max(16384), height: z.number().finite().min(0).max(16384),
  visible: z.boolean(),
}).strict();
export const previewScoreboardSchema = z.object({
  enabled: z.boolean(), x: z.number().min(0).max(1), y: z.number().min(0).max(1),
  style: z.enum(['classic', 'classic-orange', 'classic-green', 'red-blue']).optional(),
  winnerEnabled: z.boolean().optional(),
  scale: z.number().min(0.5).max(3), aspect: z.number().positive().max(100),
  left: z.number().int().min(0).max(999), right: z.number().int().min(0).max(999),
  leftName: z.string().max(100), rightName: z.string().max(100),
  leftGames: z.number().int().min(0).max(999).optional(), rightGames: z.number().int().min(0).max(999).optional(),
  clipId: z.string().max(200).optional(), winner: z.enum(['left', 'right']).optional(),
}).strict();
export const scoreboardFieldSchema = z.enum(['leftName', 'rightName', 'left', 'right', 'leftGames', 'rightGames']);
export type ScoreboardField = z.infer<typeof scoreboardFieldSchema>;
/** Monitor-only transport speeds; never part of a draft, history record or export request. */
export const PREVIEW_SPEEDS = [0.25, 0.5, 1, 1.25, 1.5] as const;
export type PreviewSpeed = (typeof PREVIEW_SPEEDS)[number];
export const nativePreviewCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bounds'), bounds: previewBoundsSchema }).strict(),
  z.object({ type: z.literal('seek'), time: z.number().finite().min(0), playing: z.boolean(), exact: z.boolean(), sequence: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal('pause'), paused: z.boolean() }).strict(),
  z.object({ type: z.literal('speed'), speed: z.literal(PREVIEW_SPEEDS) }).strict(),
  z.object({ type: z.literal('scoreboard'), scoreboard: previewScoreboardSchema }).strict(),
  z.object({ type: z.literal('scoreboard-edit'), field: scoreboardFieldSchema, clipId: z.string().max(200) }).strict(),
  z.object({ type: z.literal('retry') }).strict(),
]);
export const nativePreviewOpenSchema = z.object({
  sessionId: z.string().uuid(), mediaUrl: z.string().max(2048), bounds: previewBoundsSchema,
}).strict();
export type PreviewBounds = z.infer<typeof previewBoundsSchema>;
export type PreviewScoreboard = z.infer<typeof previewScoreboardSchema>;
export type NativePreviewCommand = z.infer<typeof nativePreviewCommandSchema>;
export type NativePreviewOpen = z.infer<typeof nativePreviewOpenSchema>;
export type NativePreviewEvent = {
  sessionId: string;
} & (
  | { type: 'state'; time: number; duration: number; paused: boolean; seeking: boolean; ended: boolean; ready: boolean; sequence: number; samples: number; decoder: string; mode: 'direct' | 'software' | 'proxy' }
  | { type: 'loading'; message: string }
  | { type: 'error'; message: string }
  | { type: 'pointer'; action: 'down' | 'move' | 'up' | 'cancel'; x: number; y: number; width: number; height: number }
  | { type: 'key'; key: string; shift: boolean; ctrl?: boolean }
  | { type: 'wheel'; delta: number; x: number; y: number; width: number; height: number }
  | { type: 'scoreboard-edit'; field: ScoreboardField; value: string; clipId: string }
);
