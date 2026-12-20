import { z } from 'zod';
const number = z.number().finite();
const positive = number.positive();
export const nativePointSchema = z.object({ x: number, y: number }).strict();
export const nativeCalibrationSchema = z.object({ width: positive.int(), height: positive.int(), points: z.array(nativePointSchema).length(4) }).strict();
export const nativeVideoSchema = z.object({
  path: z.string().min(1), width: positive.int(), height: positive.int(), duration: positive,
  fps: positive, nominalFPS: positive, nominalFrameRate: z.string().regex(/^\d+\/\d+$/).optional(), frameRate: z.string().regex(/^\d+\/\d+$/), frameCount: positive.int().optional(),
  variableFrameRate: z.boolean(), videoCodec: z.string(), profile: z.string(), pixelFormat: z.string(),
  bitDepth: positive.int(), chroma: z.string(), videoTimeBase: z.string(), videoStart: number, videoDuration: positive.optional(),
  audioCodec: z.string().optional(), audioChannels: number.int().nonnegative(), audioSampleRate: positive.int(),
  audioTimeBase: z.string(), audioStart: number, audioDuration: positive.optional(), audioBitrate: number.int().nonnegative(),
  bitrate: number.int().nonnegative(), sar: z.string(), rotation: number.int(),
  colorRange: z.string().optional(), colorPrimaries: z.string().optional(), colorTransfer: z.string().optional(), colorSpace: z.string().optional(),
  hdr: z.enum(['sdr', 'hdr10', 'hlg', 'dolbyVision', 'hdr10Plus']), masteringDisplay: z.string().optional(), maxCLL: z.string().optional(),
  dolbyVision: z.object({ profile: number.int().nonnegative(), baseLayerPresent: z.boolean(), signalCompatibilityID: number.int().nonnegative() }).strict().optional(),
  keyframes: z.array(number), audioBoundaries: z.array(number),
}).strict();
const nativeTableSampleLabelSchema = z.string().regex(/^sample_(0[1-9]|1[01])$/);
export const nativeTableSampleSchema = z.object({
  label: nativeTableSampleLabelSchema, time: number.nonnegative(), frameIndex: number.int().nonnegative(),
  points: z.array(z.object({ index: number.int().min(0).max(12), position: nativePointSchema, activation: number, valid: z.boolean() }).strict()).length(13),
}).strict();
export const nativeTableSamplesSchema = z.array(nativeTableSampleSchema).length(11).superRefine((samples, context) => {
  samples.forEach((sample, index) => {
    const expected = `sample_${String(index + 1).padStart(2, '0')}`;
    if (sample.label !== expected) context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [index, 'label'],
      message: 'Native table samples must use the fixed eleven-position order.',
    });
  });
});
export const nativeRoiSchema = z.object({ x: number.int().nonnegative(), y: number.int().nonnegative(), width: positive.int(), height: positive.int(), modelWidth: positive.int(), modelHeight: positive.int() }).strict();
export const nativeVisibilityRallySchema = z.object({
  startFrame: number.int().nonnegative(), endFrame: number.int().nonnegative(),
  startTime: number.nonnegative(), endTime: positive, leadInStartTime: number.nonnegative().optional(),
}).strict().refine((rally) => rally.endFrame >= rally.startFrame && rally.endTime > rally.startTime, {
  message: 'Native visibility rally boundaries are invalid',
}).refine((rally) => rally.leadInStartTime === undefined || rally.leadInStartTime <= rally.startTime, {
  message: 'Native visibility rally lead-in is invalid',
});
export const nativeEventSchema = z.object({
  schemaVersion: z.literal(1), taskID: z.string().uuid(), type: z.enum(['progress', 'result', 'error']),
  stage: z.string().optional(), current: number.nonnegative().optional(), total: number.nonnegative().optional(),
  calibration: nativeCalibrationSchema.optional(), tableSamples: nativeTableSamplesSchema.optional(), roi: nativeRoiSchema.optional(),
  rallies: z.array(z.object({ id: z.string(), index: positive.int(), start: number.nonnegative(), end: positive, bounceCount: positive.int(), startFrame: number.int(), endFrame: number.int() }).strict()).optional(),
  visibilityRallies: z.array(nativeVisibilityRallySchema).optional(),
  bounceTimes: z.array(number.nonnegative()).optional(),
  rallyTimebaseVersion: z.literal(1).optional(),
  observedPauses: z.array(z.object({ start: number.nonnegative(), end: positive }).strict()
    .refine(pause => pause.end > pause.start)).optional(),
  // contracts.ts imports this module; the fast-result schema validates these arrays strictly.
  fastSegments: z.array(z.record(z.string(), z.unknown())).optional(),
  fastRallies: z.array(z.record(z.string(), z.unknown())).optional(),
  fastModel: z.object({
    computeUnits: z.enum(['cpuOnly', 'cpuAndNeuralEngine', 'cpuAndGPU', 'all']),
    precision: z.enum(['float32', 'float16']),
    batchSize: positive.int(),
    samplingFrameCount: positive.int(),
    view: z.enum(['center_4x3', 'full_frame']),
    inputWidth: z.union([z.literal(340), z.literal(448)]),
    inputHeight: z.union([z.literal(255), z.literal(252)]),
    osVersion: z.string().min(1),
    preprocessing: z.string().min(1),
  }).strict().optional(),
  // TableNet D2 records in the shared snake_case shape; contracts.ts validates them strictly.
  viewSelection: z.record(z.string(), z.unknown()).optional(),
  tableAnalysis: z.record(z.string(), z.unknown()).optional(),
  video: nativeVideoSchema.optional(), outputPath: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
}).strict();
export type NativeVideo = z.infer<typeof nativeVideoSchema>;
export type NativeEvent = z.infer<typeof nativeEventSchema>;
