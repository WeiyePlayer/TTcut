import { z } from 'zod';
import { nativeVideoSchema, nativeTableSamplesSchema } from './native-contracts';

export const DEVICE_VALUES = ['auto', 'directml', 'cuda', 'cpu'] as const;
export const PRE_ROLL_VALUES = [1.5, 2.5, 5] as const;
export const POST_ROLL_VALUES = [0.5, 1, 2, 4] as const;
export const HIGHLIGHT_VALUES = [3, 5, 7] as const;
export const BLURBALL_CONFIDENCE_THRESHOLD_DEFAULT = 0.7;
export const BLURBALL_STAGE1_CONFIDENCE_THRESHOLD_DEFAULT = 0.3;
export const BLURBALL_CONFIDENCE_THRESHOLD_MIN = 0.1;
export const BLURBALL_CONFIDENCE_THRESHOLD_MAX = 0.95;
export const BLURBALL_CONFIDENCE_THRESHOLD_STEP = 0.05;
export const BLURBALL_ANALYSIS_MODE_VALUES = ['full', 'two_stage'] as const;
export const BLURBALL_ANALYSIS_MODE_DEFAULT = 'full' as const;
export const BLURBALL_REFINEMENT_EXPANSION_SECONDS = 0.75;
export const RALLY_RECOGNITION_METHOD_VALUES = ['bounce_events', 'continuous_visibility', 'hybrid_motion_bounce', 'mobilenet_small', 'mobilenet_v4'] as const;
export const RALLY_RECOGNITION_METHOD_DEFAULT = 'hybrid_motion_bounce' as const;
export const FAST_RALLY_RECOGNITION_METHOD_DEFAULT = 'mobilenet_v4' as const;
export const DURATION_HIGHLIGHT_TIER_VALUES = ['short_rally', 'rally', 'long_rally'] as const;
export const DURATION_HIGHLIGHT_SECONDS = {
  short_rally: 2.7,
  rally: 4,
  long_rally: 4.8,
} as const;
export const BALL_MODEL_PROFILE_VALUES = ['tracknet_v1', 'blurball_v1'] as const;
export const ANALYSIS_MODE_VALUES = ['standard', 'fast'] as const;
export const ANALYSIS_MODE_DEFAULT = 'fast' as const;
export const MOBILENET_SMALL = {
  checkpoint_sha256: '3ae84a103f1ba6a7e1662c465a17ab2899f4764d5b4380a189da82774f4f459a',
  config_sha256: '1296809b240496f31e4df6e7c1a12ae3dfc44a6330f48c5ab9471f828a92cf5f',
  model_id: '54429b3382cb9e85-6fps-merged75v-ema-refit-v5',
  algorithm: 'huji_evidence_refinement_v1',
  analysis_fps: 6,
  min_play_seconds: 2,
  input_height: 256,
  policy_filename: 'rally_decoder_v5_merged75v_ema_6fps.json',
  /** Same bytes on both platforms: OpenCV INTER_AREA, JPEG Q95 round trip, ImageNet RGB. */
  preprocessing: 'full_frame_cv2_area_height256_jpeg95_cv2_rgb_imagenet_v1',
} as const;
/** Read-only history: V2 ep08 + C3 (fixed centre 4:3), written as result schema 5. */
export const MOBILENET_V4 = {
  checkpoint_sha256: 'ec790ac03f0e09ec1db4f204db815d9265b2e551d6baced9483dafe2dab02aa9',
  config_sha256: '07818555c062683faa71f0caf2b6713168d269a00bb055454eedc9a86a66e9c1',
  model_id: 'mobilenetv4_conv_medium_v2_ep08_ema',
  decoder_id: 'E5a_sm_moving_average0.50_vit_sc0.15_m1.15_cb0.70',
  algorithm: 'balanced_viterbi_v1',
  clip_policy_id: 'c3_v2',
  analysis_fps: 6,
  input_width: 340,
  input_height: 255,
  keep_serve_only: false,
  split_merge_max_gap_seconds: 1.5,
  min_play_with_serve_seconds: 1.5,
  min_play_without_serve_seconds: 2.0,
  max_serve_lead_seconds: 2.5,
  fallback_lead_seconds: 0.6,
  post_roll_seconds: 0.2,
  merge_tolerance_seconds: 1e-6,
  onnx_filename: 'mobilenetv4_v2_ep08_fp32.onnx',
  policy_filename: 'rally_decoder_v4_balanced_viterbi_ep08_6fps.json',
  /** Center 4:3 crop, bicubic 340x255, RGB24 ImageNet normalization (matches scan_video.py). */
  preprocessing: 'ffmpeg_setpts_fps6_near_center4x3_bicubic_340x255_imagenet_v1',
  /** Same chain with Hable HDR-to-SDR tone map before crop so Windows and macOS match on HDR. */
  hdr_preprocessing: 'ffmpeg_setpts_fps6_near_hable_center4x3_bicubic_340x255_imagenet_v1',
} as const;

export const FAST_VIEWS = ['center_4x3', 'full_frame'] as const;
export type FastView = typeof FAST_VIEWS[number];

/** New fast analyses: dual-view Step 1250 EMA + C5, one view chosen per video by TableNet D2 (schema 6). */
export const MOBILENET_V4_DUAL = {
  checkpoint_sha256: '19fcdcb5df4e456359dca65b65a5b78a912f3d2406e9023a3d71ddb9ad169d6f',
  config_sha256: '03d9d899b71720cc3d35735e1ad0a23aa75e8b2a1eb05122028920b12509321e',
  model_id: 'mobilenetv4_conv_medium_dual_s1250_ema',
  decoder_id: MOBILENET_V4.decoder_id,
  algorithm: MOBILENET_V4.algorithm,
  clip_policy_id: 'c5_v1',
  analysis_fps: 6,
  keep_serve_only: false,
  split_merge_max_gap_seconds: 1.5,
  min_play_with_serve_seconds: 1.5,
  min_play_without_serve_seconds: 2.0,
  max_serve_lead_seconds: 1.5,
  fallback_lead_seconds: 0.6,
  post_roll_seconds: 0.2,
  merge_tolerance_seconds: 1e-6,
  policy_filename: 'rally_decoder_v5_balanced_viterbi_dual1250_6fps.json',
  views: {
    center_4x3: {
      input_width: 340,
      input_height: 255,
      onnx_filename: 'mobilenetv4_dual1250_4x3_fp32.onnx',
      coreml_filename: 'MobileNetV4Dual4x3.mlmodelc',
      preprocessing: MOBILENET_V4.preprocessing,
      hdr_preprocessing: MOBILENET_V4.hdr_preprocessing,
    },
    full_frame: {
      input_width: 448,
      input_height: 252,
      onnx_filename: 'mobilenetv4_dual1250_full_fp32.onnx',
      coreml_filename: 'MobileNetV4DualFull.mlmodelc',
      /** Aspect-preserving bicubic fit inside 448x252 on black padding; no crop. */
      preprocessing: 'ffmpeg_setpts_fps6_near_fullfit_bicubic_448x252_pad0_imagenet_v1',
      hdr_preprocessing: 'ffmpeg_setpts_fps6_near_hable_fullfit_bicubic_448x252_pad0_imagenet_v1',
    },
  },
} as const;

/** TableNet D2 (`frozen_D2_v1`): fast-mode view selection and standard-mode automatic calibration. */
export const TABLENET_D2 = {
  model_id: 'tablenet_d2',
  version: 'frozen_D2_v1',
  checkpoint_sha256: '0328853bb00bd37b37fee36ca95eeefcabd4f54b1b7351011e0cf784ed84d8df',
  onnx_filename: 'tablenet_d2.onnx',
  coreml_filename: 'TableNetD2.mlmodelc',
  view_method: 'tablenet_d2_video_v2',
  aggregation_rule: 'tablenet_d2_median_v1',
  sample_count: 12,
  view_constants: {
    sample_count: 12,
    max_table_width_16x9: 0.528,
    reference_crop_width: 0.75,
    side_margin: 0.03,
    edge_table_ratio: 0.14,
    edge_free_space_ratio: 0.25,
    segment_tolerance: 0.06,
    min_reliable_frames: 6,
    min_crop_votes: 7,
    crop_equals_frame_tolerance: 0.01,
    min_presence: 0.5,
    max_truncation: 0.5,
    min_corner_score: 0.2,
    quad_margin_ratio: 0.6,
  },
} as const;
const LEGACY_RESULT_MODEL_PROFILES = BALL_MODEL_PROFILE_VALUES;

const finiteNumber = z.number().finite();
const point = z.tuple([finiteNumber, finiteNumber]);
const legacyTableSampleLabelSchema = z.enum(['first', '25_percent', '50_percent', '75_percent', 'last']);
const tableKeypointLabelSchema = z.enum([
  'close_left',
  'close_right',
  'center_left',
  'center_right',
  'far_left',
  'far_right',
  'net_left_bottom',
  'net_right_bottom',
  'net_center_bottom',
  'net_left_top',
  'net_right_top',
  'close_center',
  'far_center',
]);

const tableSampleKeypointSchema = z.object({
  keypoint: z.number().int().min(1).max(13),
  label: tableKeypointLabelSchema,
  x: finiteNumber,
  y: finiteNumber,
  activation: finiteNumber,
  valid: z.boolean(),
}).strict();

const legacyTableSampleSchema = z.object({
  label: legacyTableSampleLabelSchema,
  frame_index: z.number().int().nonnegative(),
  time_seconds: finiteNumber.nonnegative(),
  target_frame_index: z.number().int().nonnegative().nullable().optional(),
  target_time_seconds: finiteNumber.nonnegative().optional(),
  seek_method: z.enum(['frame', 'time']).optional(),
  position_error_seconds: finiteNumber.nonnegative().optional(),
  forward_seconds: finiteNumber.nonnegative(),
  keypoints: z.array(tableSampleKeypointSchema).length(13),
}).strict();

const legacyFixedTableKeypointSchema = z.discriminatedUnion('valid', [
  z.object({
    keypoint: z.number().int().min(1).max(13),
    label: tableKeypointLabelSchema,
    valid: z.literal(false),
    valid_candidate_count: z.number().int().min(0).max(1),
  }).strict(),
  z.object({
    keypoint: z.number().int().min(1).max(13),
    label: tableKeypointLabelSchema,
    valid: z.literal(true),
    valid_candidate_count: z.number().int().min(2).max(5),
    selected_samples: z.tuple([legacyTableSampleLabelSchema, legacyTableSampleLabelSchema]),
    pair_distance_pixels: finiteNumber.nonnegative(),
    x: finiteNumber,
    y: finiteNumber,
    activation: finiteNumber,
  }).strict(),
]);

const tableAnalysisV1Schema = z.object({
  schema_version: z.literal(1),
  model: z.object({
    id: z.literal('table_analyze'),
    filename: z.literal('table_analyze.pt'),
    checkpoint_identifier: z.string().min(1),
  }).strict(),
  device: z.enum(['cpu', 'cuda']),
  model_load_seconds: finiteNumber.nonnegative(),
  video_info: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: finiteNumber.positive(),
    metadata_frame_count: z.number().int().nonnegative(),
    decoded_frame_count: z.number().int().positive(),
    duration_seconds: finiteNumber.positive(),
    sampling_seconds: finiteNumber.nonnegative().optional(),
    seek_count: z.number().int().nonnegative().optional(),
    copied_frame_count: z.number().int().nonnegative().optional(),
  }).strict(),
  sampling: z.array(legacyTableSampleSchema).length(5).superRefine((samples, context) => {
    const expected = ['first', '25_percent', '50_percent', '75_percent', 'last'];
    samples.forEach((sample, index) => {
      if (sample.label !== expected[index]) context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, 'label'],
        message: 'Table samples must use the fixed five-frame order.',
      });
    });
  }),
  aggregation_rule: z.literal('closest_valid_pair_mean'),
  fixed_keypoints: z.array(legacyFixedTableKeypointSchema).length(13),
}).strict();

const tableSampleLabelSchema = z.string().regex(/^sample_\d{2}$/);
const tableSampleSchema = z.object({
  label: tableSampleLabelSchema,
  sample_ratio: finiteNumber.gt(0).lt(1),
  frame_index: z.number().int().nonnegative(),
  time_seconds: finiteNumber.nonnegative(),
  target_frame_index: z.number().int().nonnegative().nullable(),
  target_time_seconds: finiteNumber.nonnegative(),
  seek_method: z.enum(['frame', 'time']),
  position_error_seconds: finiteNumber.nonnegative(),
  forward_seconds: finiteNumber.nonnegative(),
  keypoints: z.array(tableSampleKeypointSchema).length(13),
}).strict();

const fixedTableKeypointSchema = z.discriminatedUnion('valid', [
  z.object({
    keypoint: z.number().int().min(1).max(13),
    label: tableKeypointLabelSchema,
    valid: z.literal(false),
    valid_candidate_count: z.number().int().nonnegative(),
    cluster_support: z.literal(0),
  }).strict(),
  z.object({
    keypoint: z.number().int().min(1).max(13),
    label: tableKeypointLabelSchema,
    valid: z.literal(true),
    valid_candidate_count: z.number().int().min(2),
    cluster_support: z.number().int().min(2).max(11),
    selected_samples: z.array(tableSampleLabelSchema).min(2).max(11),
    x: finiteNumber,
    y: finiteNumber,
    activation: finiteNumber,
  }).strict(),
]);

const tableAnalysisV2Schema = z.object({
  schema_version: z.literal(2),
  model: z.object({
    id: z.literal('table_analyze'),
    filename: z.literal('table_analyze.pt'),
    checkpoint_identifier: z.string().min(1),
  }).strict(),
  device: z.enum(['cpu', 'cuda']),
  model_load_seconds: finiteNumber.nonnegative(),
  video_info: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: finiteNumber.positive(),
    metadata_frame_count: z.number().int().nonnegative(),
    decoded_frame_count: z.number().int().positive(),
    duration_seconds: finiteNumber.positive(),
    sampling_seconds: finiteNumber.nonnegative(),
    seek_count: z.literal(11),
    copied_frame_count: z.literal(0),
    sample_count: z.literal(11),
  }).strict(),
  sampling: z.array(tableSampleSchema).length(11).superRefine((samples, context) => {
    samples.forEach((sample, index) => {
      const expected = `sample_${String(index + 1).padStart(2, '0')}`;
      if (sample.label !== expected) context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, 'label'],
        message: 'Table samples must use the fixed eleven-position order.',
      });
    });
  }),
  aggregation_rule: z.literal('temporal_peak_clusters_geometric_consensus'),
  fixed_keypoints: z.array(fixedTableKeypointSchema).length(13),
  consensus: z.object({
    sample_count: z.literal(11),
    semantic_support: z.number().int().min(10).max(11),
    score: finiteNumber.min(5.5),
    corner_candidate_counts: z.tuple([
      z.number().int().min(1).max(8),
      z.number().int().min(1).max(8),
      z.number().int().min(1).max(8),
      z.number().int().min(1).max(8),
    ]),
  }).strict(),
}).strict();

const tableAnalysisV3Schema = tableAnalysisV2Schema.extend({
  schema_version: z.literal(3),
  model: z.object({
    id: z.literal('table_analyze'),
    filename: z.literal('table_analyze.onnx'),
    checkpoint_identifier: z.string().min(1),
  }).strict(),
  device: z.literal('cpu'),
  provider: z.literal('cpu'),
  model_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  runtime_version: z.string().min(1),
}).strict();

const nativeTableAnalysisSchema = z.object({
  schema_version: z.literal(2),
  engine: z.literal('coreml'),
  compute_units: z.literal('cpuOnly'),
  checkpoint_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  aggregation_rule: z.literal('temporal_peak_clusters_geometric_consensus'),
  sampling: nativeTableSamplesSchema,
}).strict();

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const tableNetD2FailureSchema = z.enum([
  'missing_frame', 'duplicate_pts', 'inference_error', 'table_absent', 'table_truncated', 'invalid_quad', 'low_corner_score',
]);
const tableNetD2SampleSchema = z.object({
  index: z.number().int().min(0).max(11),
  requested_time_seconds: finiteNumber.nonnegative(),
  actual_time_seconds: finiteNumber.nonnegative().nullable(),
  reliable: z.boolean(),
  failure_reason: tableNetD2FailureSchema.nullable(),
  presence: finiteNumber.min(0).max(1).optional(),
  truncation: finiteNumber.min(0).max(1).optional(),
  visibility: z.array(finiteNumber).length(4).optional(),
  corner_scores: z.array(finiteNumber).length(4).optional(),
  point_scores: z.array(finiteNumber).length(9).optional(),
  points: z.array(point).length(9).optional(),
  corners: z.array(point).length(4).optional(),
  forward_seconds: finiteNumber.nonnegative().optional(),
  consistent: z.boolean(),
}).strict().refine((sample) => sample.reliable === (sample.failure_reason === null), {
  message: 'A TableNet D2 sample is reliable exactly when it has no failure reason',
});
const tableNetD2SamplesSchema = z.array(tableNetD2SampleSchema).length(TABLENET_D2.sample_count).superRefine((samples, context) => {
  samples.forEach((sample, index) => {
    if (sample.index !== index) context.addIssue({ code: 'custom', path: [index, 'index'], message: 'TableNet D2 samples must keep their order' });
    if (sample.consistent && !sample.reliable) context.addIssue({ code: 'custom', path: [index, 'consistent'], message: 'Only reliable frames can be consistent' });
  });
});
const tableNetD2AggregationSchema = z.object({
  reliable_count: z.number().int().min(6).max(12),
  consistent_count: z.number().int().min(6).max(12),
  tolerance_pixels: finiteNumber.positive(),
  corners: z.array(point).length(4),
}).strict();
const tableNetD2Refinement = (value: { sampling: z.infer<typeof tableNetD2SamplesSchema>; aggregation: z.infer<typeof tableNetD2AggregationSchema> }, context: z.RefinementCtx) => {
  const reliable = value.sampling.filter((sample) => sample.reliable).length;
  const consistent = value.sampling.filter((sample) => sample.consistent).length;
  if (reliable !== value.aggregation.reliable_count || consistent !== value.aggregation.consistent_count) {
    context.addIssue({ code: 'custom', message: 'TableNet D2 aggregation counts must match its samples' });
  }
};

/** Windows standard-mode automatic calibration with TableNet D2 (median of consistent frames). */
const tableAnalysisV4Schema = z.object({
  schema_version: z.literal(4),
  model: z.object({
    id: z.literal(TABLENET_D2.model_id),
    version: z.literal(TABLENET_D2.version),
    filename: z.literal(TABLENET_D2.onnx_filename),
    checkpoint_sha256: z.literal(TABLENET_D2.checkpoint_sha256),
  }).strict(),
  device: z.literal('cpu'),
  provider: z.literal('cpu'),
  model_sha256: sha256Schema,
  runtime_version: z.string().min(1),
  model_load_seconds: finiteNumber.nonnegative(),
  video_info: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    duration_seconds: finiteNumber.positive(),
    hdr: z.boolean(),
    sample_count: z.literal(TABLENET_D2.sample_count),
    sampling_seconds: finiteNumber.nonnegative(),
    inference_seconds: finiteNumber.nonnegative(),
  }).strict(),
  aggregation_rule: z.literal(TABLENET_D2.aggregation_rule),
  sampling: tableNetD2SamplesSchema,
  aggregation: tableNetD2AggregationSchema,
}).strict().superRefine(tableNetD2Refinement);

/** macOS native counterpart of table analysis v4 (Core ML TableNet D2). */
const nativeTableAnalysisV3Schema = z.object({
  schema_version: z.literal(3),
  engine: z.literal('coreml'),
  compute_units: z.literal('cpuOnly'),
  model_id: z.literal(TABLENET_D2.model_id),
  checkpoint_sha256: z.literal(TABLENET_D2.checkpoint_sha256),
  model_sha256: sha256Schema,
  aggregation_rule: z.literal(TABLENET_D2.aggregation_rule),
  hdr: z.boolean(),
  sampling: tableNetD2SamplesSchema,
  aggregation: tableNetD2AggregationSchema,
}).strict().superRefine(tableNetD2Refinement);

export const tableAnalysisSchema = z.union([
  tableAnalysisV1Schema,
  tableAnalysisV2Schema,
  tableAnalysisV3Schema,
  tableAnalysisV4Schema,
  nativeTableAnalysisSchema,
  nativeTableAnalysisV3Schema,
]);
/** New automatic calibrations: only the TableNet D2 records are written. */
export const currentTableAnalysisSchema = z.union([tableAnalysisV4Schema, nativeTableAnalysisV3Schema]);

export const calibrationSchema = z.object({
  video_width: z.number().int().positive(),
  video_height: z.number().int().positive(),
  points: z.object({
    top_left: point,
    top_right: point,
    bottom_right: point,
    bottom_left: point,
  }).strict(),
}).strict();

const manualCalibrationChoiceSchema = z.object({ method: z.literal('manual'), calibration: calibrationSchema }).strict();
const automaticCalibrationChoiceSchema = z.object({ method: z.literal('automatic') }).strict();
const precalibratedCalibrationChoiceSchema = z.object({ method: z.literal('precalibrated'), calibration: calibrationSchema, table_analysis: tableAnalysisSchema.optional() }).strict();

// Calibrated standard-mode workers never receive `none`.
const workerCalibrationChoiceSchema = z.discriminatedUnion('method', [
  manualCalibrationChoiceSchema,
  automaticCalibrationChoiceSchema,
  precalibratedCalibrationChoiceSchema,
]);

// `none` is valid only for fast analysis, which never calibrates the table.
export const calibrationChoiceSchema = z.discriminatedUnion('method', [
  manualCalibrationChoiceSchema,
  automaticCalibrationChoiceSchema,
  precalibratedCalibrationChoiceSchema,
  z.object({ method: z.literal('none') }).strict(),
]);

const analysisVideoMetadataSchema = z.object({
  duration_seconds: finiteNumber.positive(),
  fps: finiteNumber.positive(),
  frame_count: z.number().int().positive().nullable(),
  variable_frame_rate: z.boolean(),
  /** Optional on standard requests: TableNet D2 calibration samples use the Hable tone map. */
  hdr: z.boolean().optional(),
}).strict();

export const analysisRequestV1Schema = z.object({
  schema_version: z.literal(1),
  task_id: z.string().uuid(),
  video_path: z.string().min(1),
  device: z.enum(DEVICE_VALUES),
  video_metadata: analysisVideoMetadataSchema,
  calibration_choice: workerCalibrationChoiceSchema,
  blurball_confidence_threshold: finiteNumber
    .min(BLURBALL_CONFIDENCE_THRESHOLD_MIN)
    .max(BLURBALL_CONFIDENCE_THRESHOLD_MAX)
    .default(BLURBALL_CONFIDENCE_THRESHOLD_DEFAULT),
}).strict();

const blurballFullAnalysisConfigSchema = z.object({
  mode: z.literal('full'),
  confidence_threshold: finiteNumber
    .min(BLURBALL_CONFIDENCE_THRESHOLD_MIN)
    .max(BLURBALL_CONFIDENCE_THRESHOLD_MAX),
}).strict();

const blurballTwoStageAnalysisConfigSchema = z.object({
  mode: z.literal('two_stage'),
  stage1_confidence_threshold: finiteNumber
    .min(BLURBALL_CONFIDENCE_THRESHOLD_MIN)
    .max(BLURBALL_CONFIDENCE_THRESHOLD_MAX),
  stage2_confidence_threshold: finiteNumber
    .min(BLURBALL_CONFIDENCE_THRESHOLD_MIN)
    .max(BLURBALL_CONFIDENCE_THRESHOLD_MAX),
}).strict();

export const blurballAnalysisConfigSchema = z.discriminatedUnion('mode', [
  blurballFullAnalysisConfigSchema,
  blurballTwoStageAnalysisConfigSchema,
]);

export const rallyRecognitionConfigSchema = z.object({
  method: z.enum(['bounce_events', 'continuous_visibility']),
}).strict();

export const analysisRequestV2Schema = z.object({
  schema_version: z.literal(2),
  task_id: z.string().uuid(),
  video_path: z.string().min(1),
  device: z.enum(DEVICE_VALUES),
  video_metadata: analysisVideoMetadataSchema,
  calibration_choice: workerCalibrationChoiceSchema,
  analysis: blurballAnalysisConfigSchema,
}).strict();

export const analysisRequestV3Schema = analysisRequestV2Schema.extend({
  schema_version: z.literal(3),
  rally_recognition: rallyRecognitionConfigSchema,
}).strict();

// Schema v4 is intentionally only emitted by a local development run when a
// TrackNet test weight has been configured outside the application package.
export const analysisRequestV4Schema = analysisRequestV3Schema.extend({
  schema_version: z.literal(4),
  ball_model_profile: z.enum(BALL_MODEL_PROFILE_VALUES),
}).strict();

export const analysisRequestV5Schema = analysisRequestV4Schema.extend({
  schema_version: z.literal(5),
  ball_model_profile: z.literal('blurball_v1'),
  analysis: z.object({ mode: z.literal('full'), confidence_threshold: z.literal(0.30) }).strict(),
  rally_recognition: z.object({ method: z.literal('hybrid_motion_bounce') }).strict(),
}).strict();

export const analysisRequestV6Schema = z.object({
  schema_version: z.literal(6),
  task_id: z.string().uuid(),
  video_path: z.string().min(1),
  device: z.enum(DEVICE_VALUES),
  video_metadata: analysisVideoMetadataSchema.extend({
    // Displayed (upright) dimensions; HDR input is tone-mapped like macOS.
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    hdr: z.boolean(),
  }).strict(),
  analysis_mode: z.literal('fast'),
  rally_recognition: z.object({ method: z.literal('mobilenet_small') }).strict(),
  sampling_fps: z.literal(MOBILENET_SMALL.analysis_fps),
}).strict();

export const analysisRequestV7Schema = z.object({
  schema_version: z.literal(7),
  task_id: z.string().uuid(),
  video_path: z.string().min(1),
  device: z.enum(DEVICE_VALUES),
  video_metadata: analysisVideoMetadataSchema.extend({
    // Displayed (upright) dimensions; stream duration drives C3 bounds when present.
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    hdr: z.boolean(),
    video_duration_seconds: finiteNumber.positive().nullable().optional(),
  }).strict(),
  analysis_mode: z.literal('fast'),
  rally_recognition: z.object({ method: z.literal('mobilenet_v4') }).strict(),
  sampling_fps: z.literal(MOBILENET_V4.analysis_fps),
}).strict();

export const analysisRequestSchema = z.union([
  analysisRequestV7Schema,
  analysisRequestV6Schema,
  analysisRequestV5Schema,
  analysisRequestV1Schema,
  analysisRequestV2Schema,
  analysisRequestV3Schema,
  analysisRequestV4Schema,
]);

export const mediaFidelitySchema = z.object({
  hdr: z.enum(['sdr', 'hdr10', 'hlg', 'dolbyVision', 'hdr10Plus']),
  bit_depth: z.number().int().positive(),
  chroma: z.string().min(1),
  mastering_display: z.string().nullable(),
  max_cll: z.string().nullable(),
  dolby_vision: z.object({
    profile: z.number().int().nonnegative(),
    base_layer_present: z.boolean(),
    signal_compatibility_id: z.number().int().nonnegative(),
  }).strict().optional(),
}).strict();

export const videoMetadataSchema = z.object({
  path: z.string().min(1),
  duration_seconds: finiteNumber.nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: finiteNumber.positive(),
  nominal_fps: finiteNumber.positive().nullable().optional(),
  average_fps_ratio: z.string().regex(/^\d+\/\d+$/).nullable().optional(),
  nominal_fps_ratio: z.string().regex(/^\d+\/\d+$/).nullable().optional(),
  variable_frame_rate: z.boolean(),
  video_codec: z.string().min(1),
  audio_codec: z.string().nullable(),
  container: z.enum(['mp4', 'mov']),
  frame_count: z.number().int().positive().nullable().optional(),
  average_bitrate: z.number().int().positive().nullable().optional(),
  audio_bitrate: z.number().int().positive().nullable().optional(),
  pixel_format: z.string().nullable().optional(),
  media_fidelity: mediaFidelitySchema.optional(),
  native_video: nativeVideoSchema.optional(),
  audio_sample_rate: z.number().int().positive().nullable().optional(),
  audio_channels: z.number().int().positive().nullable().optional(),
  video_duration_seconds: finiteNumber.positive().nullable().optional(),
  audio_duration_seconds: finiteNumber.positive().nullable().optional(),
  video_start_time_seconds: finiteNumber.nullable().optional(),
  audio_start_time_seconds: finiteNumber.nullable().optional(),
  video_time_base: z.string().nullable().optional(),
  audio_time_base: z.string().nullable().optional(),
  rotation: finiteNumber.nullable().optional(),
  sample_aspect_ratio: z.string().nullable().optional(),
  display_aspect_ratio: z.string().nullable().optional(),
  color_range: z.string().nullable().optional(),
  color_space: z.string().nullable().optional(),
  color_transfer: z.string().nullable().optional(),
  color_primaries: z.string().nullable().optional(),
}).strict();

export const bounceRallySchema = z.object({
  id: z.string().regex(/^rally_\d{3,}$/),
  index: z.number().int().positive(),
  bounce_count: z.number().int().positive(),
  start_time_seconds: finiteNumber.nonnegative(),
  end_time_seconds: finiteNumber.positive(),
}).strict().refine(
  (rally) => rally.end_time_seconds > rally.start_time_seconds,
  { message: 'Rally end time must be after start time' },
);

export const continuousVisibilityRallySchema = z.object({
  id: z.string().regex(/^rally_\d{3,}$/),
  index: z.number().int().positive(),
  start_time_seconds: finiteNumber.nonnegative(),
  end_time_seconds: finiteNumber.positive(),
  lead_in_start_time_seconds: finiteNumber.nonnegative().optional(),
}).strict().refine(
  (rally) => rally.end_time_seconds > rally.start_time_seconds,
  { message: 'Rally end time must be after start time' },
).refine(
  (rally) => rally.lead_in_start_time_seconds === undefined
    || rally.lead_in_start_time_seconds <= rally.start_time_seconds,
  { message: 'Rally lead-in must not start after the rally' },
);

export const continuousVisibilityBoardCountRallySchema = z.object({
  id: z.string().regex(/^rally_\d{3,}$/),
  index: z.number().int().positive(),
  bounce_count: z.number().int().nonnegative(),
  start_time_seconds: finiteNumber.nonnegative(),
  end_time_seconds: finiteNumber.positive(),
  lead_in_start_time_seconds: finiteNumber.nonnegative().optional(),
}).strict().refine(
  (rally) => rally.end_time_seconds > rally.start_time_seconds,
  { message: 'Rally end time must be after start time' },
).refine(
  (rally) => rally.lead_in_start_time_seconds === undefined
    || rally.lead_in_start_time_seconds <= rally.start_time_seconds,
  { message: 'Rally lead-in must not start after the rally' },
);

const smallPhaseLabelSchema = z.enum(['serve', 'play', 'other']);
const smallPhaseObjectSchema = z.object({
  label: smallPhaseLabelSchema,
  start_frame: z.number().int().positive(),
  end_frame: z.number().int().positive(),
  start_sec: finiteNumber.nonnegative(),
  end_sec: finiteNumber.positive(),
  duration_sec: finiteNumber.positive(),
  mean_score: finiteNumber.min(0).max(1).optional(),
}).strict();
const validPhase = (phase: { start_sec: number; end_sec: number; start_frame: number; end_frame: number }) => (
  phase.end_sec > phase.start_sec && phase.end_frame >= phase.start_frame
);
export const smallPhaseSchema = smallPhaseObjectSchema.refine(validPhase, { message: 'Phase end must be after its start' });

export const mobilenetSmallRallySchema = z.object({
  id: z.string().regex(/^rally_\d{3,}$/),
  index: z.number().int().positive(),
  start_time_seconds: finiteNumber.nonnegative(),
  end_time_seconds: finiteNumber.positive(),
  kind: z.enum(['serve_and_play', 'serve_only', 'play_only']),
  has_serve: z.boolean(),
  has_play: z.boolean(),
  touches_video_start: z.boolean(),
  touches_video_end: z.boolean(),
  phases: z.array(smallPhaseObjectSchema.extend({ label: z.enum(['serve', 'play']) }).strict()
    .refine(validPhase, { message: 'Phase end must be after its start' })).min(1),
  default_clip_start_time_seconds: finiteNumber.nonnegative().optional(),
}).strict().refine(
  (rally) => rally.end_time_seconds > rally.start_time_seconds,
  { message: 'Rally end time must be after start time' },
);

export const mobilenetV4RallySchema = z.object({
  id: z.string().regex(/^rally_\d{3,}$/),
  index: z.number().int().positive(),
  source_rally_id: z.number().int().positive(),
  start_time_seconds: finiteNumber.nonnegative(),
  end_time_seconds: finiteNumber.positive(),
  kind: z.enum(['serve_and_play', 'play_only']),
  has_serve: z.boolean(),
  has_play: z.boolean(),
  touches_video_start: z.boolean(),
  touches_video_end: z.boolean(),
  phases: z.array(smallPhaseObjectSchema.extend({ label: z.enum(['serve', 'play']) }).strict()
    .refine(validPhase, { message: 'Phase end must be after its start' })).min(1),
  default_clip_start_time_seconds: finiteNumber.nonnegative(),
  default_clip_end_time_seconds: finiteNumber.positive(),
}).strict().refine(
  (rally) => rally.end_time_seconds > rally.start_time_seconds,
  { message: 'Rally end time must be after start time' },
).refine(
  (rally) => rally.default_clip_end_time_seconds > rally.default_clip_start_time_seconds,
  { message: 'Default clip end time must be after default clip start time' },
);

export const rallySchema = z.union([
  bounceRallySchema,
  continuousVisibilityRallySchema,
  continuousVisibilityBoardCountRallySchema,
  mobilenetSmallRallySchema,
  mobilenetV4RallySchema,
]);

const analysisResultBaseSchema = z.object({
  video: videoMetadataSchema,
  source_video: videoMetadataSchema.optional(),
  processing: z.object({
    mode: z.enum(['source_cfr', 'normalized_cfr', 'original_vfr', 'vfr_fallback']),
    target_fps_ratio: z.string().regex(/^\d+\/\d+$/).nullable(),
    encoder: z.enum(['libopenh264', 'libx264', 'libx265']).nullable(),
    warning_code: z.string().min(1).nullable(),
  }).strict().optional(),
  calibration: calibrationSchema.optional(),
  table_analysis: tableAnalysisSchema.optional(),
  inference_runtime: z.object({ engine: z.literal('coreml'), compute_units: z.enum(['cpuOnly', 'cpuAndGPU', 'cpuAndNeuralEngine']), precision: z.enum(['float32', 'float16']).optional(), prediction_concurrency: z.number().int().positive().optional(), checkpoint_sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
  model_provenance: z.object({
    // TrackNet remains readable for legacy history and explicit local development analyses.
    profile: z.enum(LEGACY_RESULT_MODEL_PROFILES),
    component_version: z.string().min(1).nullable(),
    runtime: z.object({
      format: z.literal('onnx'),
      provider: z.enum(['directml', 'cpu']),
      model_filename: z.literal('blurball_best.onnx'),
      model_sha256: z.string().regex(/^[a-f0-9]{64}$/),
      runtime_version: z.string().min(1),
      batch_size: z.number().int().positive().optional(),
      fallback_reason: z.string().min(1).optional(),
    }).strict().optional(),
    trajectory: z.object({
      frame_count: z.number().int().nonnegative(),
      detected_frames: z.number().int().nonnegative(),
      missing_frames: z.number().int().nonnegative(),
    }).strict().refine(
      (value) => value.detected_frames + value.missing_frames === value.frame_count,
      { message: 'Trajectory detection counts must match the evaluated frame count' },
    ).optional(),
    roi: z.object({
      x: z.number().int().nonnegative(),
      y: z.number().int().nonnegative(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    }).strict(),
    main_input: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).strict(),
    aux_input: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).strict().nullable(),
    detection: z.object({
      confidence_threshold: finiteNumber.min(0).max(1),
      step: z.union([z.literal(1), z.literal(3)]),
      maximum_displacement_pixels: finiteNumber.positive(),
      landing_region: z.literal('expanded_table'),
    }).strict().optional(),
    analysis: z.object({
      schema_version: z.literal(2),
      mode: z.enum(BLURBALL_ANALYSIS_MODE_VALUES),
      interval_expansion_seconds: finiteNumber.nonnegative().optional(),
      stages: z.array(z.object({
        name: z.enum(['full', 'candidate', 'refinement']),
        confidence_threshold: finiteNumber.min(0).max(1),
        window_size: z.literal(3),
        window_stride: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(9)]),
        temporal_stride: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
        interpolated_frames: z.number().int().nonnegative().optional(),
        retained_output: z.enum(['all_window_frames', 'center_frame']),
      }).strict()).min(1),
    }).strict().optional(),
    tracknet: z.object({
      confidence_threshold: finiteNumber.min(0).max(1),
      roi_model_scale: finiteNumber.positive(),
      inference_seconds: finiteNumber.nonnegative(),
      predictor_seconds: finiteNumber.nonnegative(),
      detected_frames: z.number().int().nonnegative(),
      missing_frames: z.number().int().nonnegative(),
    }).strict().optional(),
  }).strict().optional(),
}).strict();

export const legacyAnalysisResultV1Schema = analysisResultBaseSchema.extend({
  schema_version: z.literal(1),
  rallies: z.array(bounceRallySchema),
  bounce_times_seconds: z.array(finiteNumber.nonnegative()).optional(),
}).strict();

export const bounceAnalysisResultV2Schema = analysisResultBaseSchema.extend({
  schema_version: z.literal(2),
  rallies: z.array(bounceRallySchema),
  bounce_times_seconds: z.array(finiteNumber.nonnegative()),
  rally_recognition: z.object({
    method: z.literal('bounce_events'),
    maximum_gap_seconds: finiteNumber.nonnegative(),
    minimum_bounce_count: z.number().int().positive(),
  }).strict(),
}).strict();

export const continuousVisibilityAnalysisResultV2Schema = analysisResultBaseSchema.extend({
  schema_version: z.literal(2),
  rallies: z.array(continuousVisibilityRallySchema),
  rally_recognition: z.object({
    method: z.literal('continuous_visibility'),
    detection_confidence_threshold: finiteNumber.nonnegative().max(1).optional(),
    start_visible_seconds: finiteNumber.positive(),
    end_invisible_seconds: finiteNumber.positive(),
    motion_filter: z.object({
      minimum_horizontal_excursion_ratio: finiteNumber.positive(),
      maximum_reversal_gap_seconds: finiteNumber.positive(),
      minimum_horizontal_to_vertical_range_ratio: finiteNumber.positive(),
      maximum_monotonic_vertical_reversals: z.number().int().nonnegative(),
      minimum_monotonic_horizontal_range_ratio: finiteNumber.positive(),
      minimum_monotonic_duration_seconds: finiteNumber.positive().optional(),
      short_vertical_filter_seconds: finiteNumber.positive().optional(),
      maximum_short_vertical_range_ratio: finiteNumber.positive().optional(),
      vertical_exchange_enabled: z.boolean().optional(),
      minimum_vertical_to_horizontal_range_ratio: finiteNumber.positive().optional(),
      end_on_min_opposing_edge_balance: finiteNumber.positive().max(1).optional(),
      end_on_min_screen_aspect_ratio: finiteNumber.positive().optional(),
    }).strict().optional(),
    fragment_bridge: z.object({
      maximum_gap_seconds: finiteNumber.positive(),
      maximum_boundary_displacement_ratio: finiteNumber.positive(),
      maximum_boundary_speed_ratio_per_second: finiteNumber.positive(),
    }).strict().optional(),
    tracknet_filter: z.object({
      minimum_rally_seconds: finiteNumber.positive(),
      strong_evidence_minimum_rally_seconds: finiteNumber.positive().optional(),
      strong_evidence_minimum_expanded_table_ratio: finiteNumber.min(0).max(1).optional(),
      minimum_horizontal_run_reversals: z.number().int().positive(),
      short_rally_seconds: finiteNumber.positive(),
      minimum_short_rally_expanded_table_ratio: finiteNumber.min(0).max(1),
      expanded_table_length_margin_cm: finiteNumber.nonnegative(),
      expanded_table_width_margin_cm: finiteNumber.nonnegative(),
      reliable_fragment_bridge_seconds: finiteNumber.positive(),
    }).strict().optional(),
    inter_rally_fragment_filter: z.object({
      side_on_views_only: z.boolean(),
      minimum_candidate_seconds: finiteNumber.positive(),
      maximum_candidate_seconds: finiteNumber.positive(),
      maximum_expanded_table_ratio: finiteNumber.min(0).max(1),
      minimum_visible_run_count: z.number().int().positive(),
      minimum_one_way_range_ratio: finiteNumber.positive(),
      maximum_sparse_visibility_ratio: finiteNumber.min(0).max(1),
      minimum_contiguous_flight_seconds: finiteNumber.positive(),
      minimum_coherent_reversal_ratio: finiteNumber.positive(),
      minimum_coherent_flight_displacement_ratio: finiteNumber.positive(),
      expanded_table_length_margin_cm: finiteNumber.nonnegative(),
      expanded_table_width_margin_cm: finiteNumber.nonnegative(),
      motion_refinement: z.object({
        version: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
        minimum_motion_run_seconds: finiteNumber.positive(),
        minimum_horizontal_range_ratio: finiteNumber.positive(),
        minimum_speed_ratio_per_second: finiteNumber.positive(),
        reversal_range_ratio: finiteNumber.positive(),
        gap_minimum_motion_range_ratio: finiteNumber.positive(),
        gap_minimum_motion_support_ratio: finiteNumber.min(0).max(1),
        short_gap_seconds: finiteNumber.positive(),
        long_gap_seconds: finiteNumber.positive(),
        stationary_run_seconds: finiteNumber.positive(),
        boundary_context_seconds: finiteNumber.nonnegative(),
      }).strict().optional(),
      long_candidate_segmentation: z.object({
        minimum_candidate_seconds: finiteNumber.positive(),
        minimum_motion_run_seconds: finiteNumber.positive(),
        minimum_motion_run_horizontal_range_ratio: finiteNumber.positive(),
        short_gap_seconds: finiteNumber.positive(),
        long_gap_seconds: finiteNumber.positive(),
        minimum_visible_gap_ratio: finiteNumber.min(0).max(1),
        minimum_stationary_run_seconds: finiteNumber.positive(),
        boundary_context_seconds: finiteNumber.nonnegative(),
        leading_pass_minimum_motion_seconds: finiteNumber.positive(),
        leading_pass_minimum_run_count: z.number().int().positive(),
        leading_pass_maximum_expanded_table_ratio: finiteNumber.min(0).max(1),
        internal_transfer_minimum_motion_seconds: finiteNumber.positive(),
        internal_transfer_minimum_strict_table_ratio: finiteNumber.min(0).max(1),
      }).strict().optional(),
    }).strict().optional(),
  }).strict(),
}).strict();

export const SOURCE_TIME_RALLY_TIMEBASE = {
  version: 1, maximum_clock_hz: 30, selection: 'nearest_source_observation',
  pause_window_seconds: 0.5, pause_minimum_seconds: 0.75,
  pause_minimum_support_seconds: 0.3, pause_maximum_speed_ratio_per_second: 0.35,
  pause_maximum_observation_gap_seconds: 0.1, pause_boundary_context_seconds: 0.2,
} as const;
const sourceTimeRallyTimebaseSchema = z.object({
  version: z.literal(1), maximum_clock_hz: z.literal(30), selection: z.literal('nearest_source_observation'),
  pause_window_seconds: z.literal(0.5), pause_minimum_seconds: z.literal(0.75),
  pause_minimum_support_seconds: z.literal(0.3), pause_maximum_speed_ratio_per_second: z.literal(0.35),
  pause_maximum_observation_gap_seconds: z.literal(0.1), pause_boundary_context_seconds: z.literal(0.2),
}).strict();
const observedPauseFragmentSchema = z.object({
  start_time_seconds: finiteNumber.nonnegative(), end_time_seconds: finiteNumber.positive(),
  evidence: z.tuple([z.object({ reason: z.literal('observed_pause') }).strict()]),
}).strict().refine(f => f.end_time_seconds > f.start_time_seconds);

export const continuousVisibilityAnalysisResultV3Schema = continuousVisibilityAnalysisResultV2Schema.extend({
  schema_version: z.literal(3),
  rallies: z.array(continuousVisibilityBoardCountRallySchema),
  bounce_times_seconds: z.array(finiteNumber.nonnegative()),
  excluded_fragments: z.array(observedPauseFragmentSchema).optional(),
  rally_recognition: continuousVisibilityAnalysisResultV2Schema.shape.rally_recognition.extend({
    timebase: sourceTimeRallyTimebaseSchema.optional(),
    board_count: z.object({
      detector: z.literal('blurball_trajectory_change'),
      source_path: z.literal('worker/ttcut_worker/blurball_bounce.py'),
      source_sha256: z.literal('e1e7674cd1209a6f4deffe5ff0e57633e2859605f031b1c012cb2d16c9f49ea8'),
      minimum_interval_seconds: z.literal(0.315),
      landing_region: z.literal('expanded_table'),
      table_length_margin_cm: z.literal(35),
      table_width_margin_cm: z.literal(25),
    }).strict(),
  }).strict(),
}).strict().superRefine((result, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  if ((result.rally_recognition.timebase !== undefined) !== (result.excluded_fragments !== undefined)) {
    invalid('Source-time decisions must include both timebase provenance and exclusions');
  }
  const excluded = result.excluded_fragments ?? [];
  for (const [index, fragment] of excluded.entries()) {
    if (fragment.end_time_seconds > result.video.duration_seconds
      || (index > 0 && fragment.start_time_seconds < excluded[index - 1]!.end_time_seconds)) {
      invalid('Observed pauses must be ordered, non-overlapping and source-bound');
    }
  }
  for (const [index, time] of result.bounce_times_seconds.entries()) {
    if (time > result.video.duration_seconds
      || (index > 0 && time <= result.bounce_times_seconds[index - 1]!)
      || excluded.some(f => f.start_time_seconds <= time && time < f.end_time_seconds)) {
      invalid('Bounce times must be ordered, unique and source-bound');
    }
  }
  for (const rally of result.rallies) {
    if (result.rally_recognition.timebase && (rally.end_time_seconds > result.video.duration_seconds
      || excluded.some(f => rally.start_time_seconds < f.end_time_seconds && rally.end_time_seconds >= f.start_time_seconds))) {
      invalid('Rally must be source-bound and outside observed pauses');
    }
    const count = result.bounce_times_seconds.filter((time) => (
      time >= rally.start_time_seconds && time <= rally.end_time_seconds
    )).length;
    if (rally.bounce_count !== count) invalid('Rally board count must match bounce times');
  }
});

const metricSeriesSchema = z.array(finiteNumber.nonnegative().nullable());
const excludedEvidenceSchema = z.discriminatedUnion('reason', [
  z.object({
    reason: z.literal('dead_bounce_cluster'),
    bounce_times_seconds: z.array(finiteNumber.nonnegative()).min(3),
    intervals: z.array(finiteNumber.positive()).min(2),
    rebound_heights: metricSeriesSchema,
    departure_speeds: metricSeriesSchema,
    matched_metrics: z.array(z.enum(['intervals', 'rebound_heights', 'departure_speeds'])).min(2),
  }).strict(),
  z.object({
    reason: z.literal('slow_transfer'), duration_seconds: finiteNumber.positive(),
    span_ratio: finiteNumber.nonnegative(), speed_ratio_per_second: finiteNumber.nonnegative(),
    bounce_times_seconds: z.array(finiteNumber.nonnegative()),
  }).strict(),
  z.object({ reason: z.literal('zero_bounce_rally'), bounce_count: z.literal(0) }).strict(),
  z.object({ reason: z.literal('observed_pause') }).strict(),
]);

export const excludedFragmentSchema = z.object({
  start_time_seconds: finiteNumber.nonnegative(), end_time_seconds: finiteNumber.positive(),
  evidence: z.array(excludedEvidenceSchema).min(1),
}).strict().refine(f => f.end_time_seconds > f.start_time_seconds);

// Keep v1 history readable without silently relabelling its original rules.
const hybridRecognitionV1Schema = z.object({
    method: z.literal('hybrid_motion_bounce'), version: z.literal(1),
    motion_filter: continuousVisibilityAnalysisResultV2Schema.shape.rally_recognition.shape.motion_filter.unwrap(),
    fragment_bridge: continuousVisibilityAnalysisResultV2Schema.shape.rally_recognition.shape.fragment_bridge.unwrap(),
    transfer_filter_version: z.literal(1),
    slow_transfer_filter: z.object({
      minimum_seconds: z.literal(0.85), minimum_displacement_ratio: z.literal(0.30),
      maximum_speed_ratio: z.literal(0.85), fast_flight_speed_ratio: z.literal(1),
    }).strict(),
    detection_confidence_threshold: z.literal(0.30),
    start_visible_seconds: finiteNumber.positive(), end_invisible_seconds: finiteNumber.positive(),
    dead_bounce_filter: z.object({
      minimum_bounces: z.literal(3), maximum_gap_seconds: z.literal(1),
      decay_ratio: z.literal(0.85), minimum_decay_metrics: z.literal(2), reenergization_veto: z.literal(false),
    }).strict(),
    transfer_filter: continuousVisibilityAnalysisResultV2Schema.shape.rally_recognition.shape.inter_rally_fragment_filter.unwrap(),
}).strict();

const hybridRecognitionV2Schema = hybridRecognitionV1Schema.extend({
  version: z.literal(2),
  candidate_refinement_version: z.literal(1),
  transfer_filter_version: z.literal(2),
  slow_transfer_filter: hybridRecognitionV1Schema.shape.slow_transfer_filter.extend({
    strike_context_seconds: z.literal(0.25), minimum_strike_table_ratio: z.literal(0.5),
  }).strict(),
  dead_bounce_filter: hybridRecognitionV1Schema.shape.dead_bounce_filter.extend({
    reenergization_veto: z.literal(true),
    strike_protection: z.object({
      version: z.literal(1), window_seconds: z.literal(0.20),
      minimum_excursion_ratio: z.literal(0.04), minimum_speed_ratio: z.literal(0.35),
      opposed_landing_minimum_speed_ratio: z.literal(0.20), partial_exchange_version: z.literal(1),
    }).strict(),
  }).strict(),
}).strict();

const hybridRecognitionV3Schema = hybridRecognitionV2Schema.extend({
  version: z.literal(3),
  candidate_refinement_version: z.literal(2),
  transfer_filter_version: z.literal(3),
  observed_return_filter: z.object({
    maximum_gap_seconds: z.literal(0.5), minimum_displacement_ratio: z.literal(0.15),
    minimum_weak_displacement_ratio: z.literal(0.08), minimum_points: z.literal(4),
    minimum_seconds: z.literal(0.1), maximum_seconds: z.literal(0.75),
    maximum_observation_gap_seconds: z.literal(0.1), minimum_moving_steps: z.literal(3),
    minimum_step_ratio: z.literal(0.005), maximum_backtrack_ratio: z.literal(0.15),
    minimum_speed_ratio_per_second: z.literal(0.35),
  }).strict(),
  dead_bounce_filter: hybridRecognitionV2Schema.shape.dead_bounce_filter.extend({
    strike_protection: hybridRecognitionV2Schema.shape.dead_bounce_filter.shape.strike_protection.extend({
      version: z.literal(2), opposed_landing_minimum_speed_ratio: z.literal(0.10),
    }).strict(),
  }).strict(),
}).strict();

const hybridRecognitionV4Schema = hybridRecognitionV3Schema.extend({
  version: z.literal(4),
  timebase: z.object({
    maximum_clock_hz: z.literal(30), selection: z.literal('nearest_source_observation'),
    pause_window_seconds: z.literal(0.5), pause_minimum_seconds: z.literal(0.75),
    pause_minimum_support_seconds: z.literal(0.3), pause_maximum_speed_ratio_per_second: z.literal(0.35),
    pause_maximum_observation_gap_seconds: z.literal(0.1), pause_boundary_context_seconds: z.literal(0.2),
  }).strict(),
}).strict();

export const hybridAnalysisResultV3Schema = analysisResultBaseSchema.extend({
  schema_version: z.literal(3),
  rallies: z.array(bounceRallySchema),
  bounce_times_seconds: z.array(finiteNumber.nonnegative()),
  excluded_fragments: z.array(excludedFragmentSchema),
  rally_recognition: z.discriminatedUnion('version', [
    hybridRecognitionV1Schema, hybridRecognitionV2Schema, hybridRecognitionV3Schema, hybridRecognitionV4Schema,
  ]),
}).strict().superRefine((result, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  const model = result.model_provenance;
  if (model && (model.profile !== 'blurball_v1'
      || (model.detection && model.detection.confidence_threshold !== 0.30)
      || (model.analysis && (model.analysis.mode !== 'full' || model.analysis.stages.length !== 1
        || model.analysis.stages[0]!.name !== 'full' || model.analysis.stages[0]!.confidence_threshold !== 0.30)))) invalid('Hybrid results require fixed full-pass BlurBall provenance');
  for (const [i, f] of result.excluded_fragments.entries()) {
    if (f.end_time_seconds > result.video.duration_seconds || (i > 0 && f.start_time_seconds < result.excluded_fragments[i - 1]!.end_time_seconds)) invalid('Excluded fragments must be ordered, non-overlapping and source-bound');
    for (const evidence of f.evidence) {
      if (evidence.reason === 'observed_pause') {
        if (result.rally_recognition.version < 4) invalid('Observed pauses require source-time recognition');
        continue;
      }
      if (evidence.reason === 'zero_bounce_rally') continue;
      const times = evidence.bounce_times_seconds;
      if (times.some((t, j) => t < f.start_time_seconds || t >= f.end_time_seconds || (j > 0 && t <= times[j - 1]!))) invalid('Evidence bounce times must be ordered inside the exclusion');
      if (evidence.reason === 'dead_bounce_cluster') {
        if (new Set(evidence.matched_metrics).size < 2) invalid('Two distinct decay metrics are required');
        for (const name of ['intervals', 'rebound_heights', 'departure_speeds'] as const) {
          const values = evidence[name];
          if (values.length !== times.length - 1) invalid('Decay series must align with bounce flights');
          if (evidence.matched_metrics.includes(name) && values.some((v, j) => v === null || v <= 0 || (j > 0 && (values[j - 1] === null || v > values[j - 1]! * 0.85 + 1e-9)))) invalid('Matched metrics must decay at every comparable step');
        }
        if (evidence.intervals.some((v, j) => v > 1 + 1e-9 || Math.abs(v - (times[j + 1]! - times[j]!)) > 1e-9)) invalid('Dead-cluster intervals must match source times and be at most one second');
      }
    }
  }
  for (const [i, t] of result.bounce_times_seconds.entries()) {
    if (t > result.video.duration_seconds || (i > 0 && t <= result.bounce_times_seconds[i - 1]!) || result.excluded_fragments.some(f => f.start_time_seconds <= t && t < f.end_time_seconds)) invalid('Bounce times must be ordered, unique, source-bound and valid');
  }
  for (const [i, r] of result.rallies.entries()) {
    if (r.end_time_seconds > result.video.duration_seconds || (i > 0 && r.start_time_seconds <= result.rallies[i - 1]!.end_time_seconds)) invalid('Rallies must be ordered and non-overlapping');
    if (result.excluded_fragments.some(f => r.start_time_seconds < f.end_time_seconds && r.end_time_seconds >= f.start_time_seconds)) invalid('Rally overlaps an excluded fragment');
    if (r.bounce_count !== result.bounce_times_seconds.filter(t => r.start_time_seconds <= t && t <= r.end_time_seconds).length) invalid('Rally board count must match valid bounce times');
  }
});

const SMALL_EPSILON = 1e-6;

export function smallPlayDuration(rally: Pick<MobilenetSmallRally, 'phases' | 'start_time_seconds' | 'end_time_seconds'>): number {
  return rally.phases.reduce((total, phase) => total + (phase.label === 'play'
    ? Math.max(0, Math.min(phase.end_sec, rally.end_time_seconds) - Math.max(phase.start_sec, rally.start_time_seconds))
    : 0), 0);
}

export const mobilenetSmallAnalysisResultV4Schema = analysisResultBaseSchema.extend({
  schema_version: z.literal(4),
  rallies: z.array(mobilenetSmallRallySchema),
  segments: z.array(smallPhaseSchema),
  rally_recognition: z.object({
    method: z.literal('mobilenet_small'),
    version: z.literal(5),
    model_id: z.literal(MOBILENET_SMALL.model_id),
    algorithm: z.literal(MOBILENET_SMALL.algorithm),
    analysis_fps: z.literal(MOBILENET_SMALL.analysis_fps),
    min_play_seconds: z.literal(MOBILENET_SMALL.min_play_seconds),
  }).strict(),
  small_model: z.object({
    checkpoint_sha256: z.literal(MOBILENET_SMALL.checkpoint_sha256),
    config_sha256: z.literal(MOBILENET_SMALL.config_sha256),
    decoder_id: z.literal(MOBILENET_SMALL.model_id),
    preprocessing: z.string().min(1),
    engine: z.enum(['onnx', 'coreml']),
    provider: z.enum(['directml', 'cpu', 'cpuAndNeuralEngine', 'cpuAndGPU', 'cpuOnly']),
    model_filename: z.string().min(1),
    model_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    runtime_version: z.string().min(1),
    batch_size: z.number().int().positive().optional(),
    precision: z.enum(['float32', 'float16']).optional(),
    fallback_reason: z.string().min(1).optional(),
    sampling_fps: finiteNumber.positive(),
    sampling_frame_count: z.number().int().positive(),
    input_width: z.number().int().positive(),
    input_height: z.literal(MOBILENET_SMALL.input_height),
  }).strict(),
}).strict().superRefine((result, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  // Fast results are calibration-free and never claim ball tracking or board counts.
  if (result.calibration || result.table_analysis || result.model_provenance || result.inference_runtime) {
    invalid('Fast results must not include calibration or ball-model provenance');
  }
  for (const [i, rally] of result.rallies.entries()) {
    if (rally.index !== i + 1 || rally.id !== `rally_${String(i + 1).padStart(3, '0')}`) invalid('Rally identifiers must be sequential');
    if (rally.end_time_seconds > result.video.duration_seconds + SMALL_EPSILON) invalid('Rallies must be source-bound');
    if (i > 0 && rally.start_time_seconds < result.rallies[i - 1]!.end_time_seconds - SMALL_EPSILON) invalid('Rallies must be ordered and non-overlapping');
    if (smallPlayDuration(rally) + 1e-9 < MOBILENET_SMALL.min_play_seconds) invalid('Every retained rally needs at least two seconds of play');
    if (rally.default_clip_start_time_seconds !== undefined && rally.default_clip_start_time_seconds > rally.end_time_seconds) invalid('Default clip start must precede the rally end');
  }
});

export const mobilenetV4AnalysisResultV5Schema = analysisResultBaseSchema.extend({
  schema_version: z.literal(5),
  rallies: z.array(mobilenetV4RallySchema),
  segments: z.array(smallPhaseSchema),
  rally_recognition: z.object({
    method: z.literal('mobilenet_v4'),
    version: z.literal(1),
    model_id: z.literal(MOBILENET_V4.model_id),
    decoder_id: z.literal(MOBILENET_V4.decoder_id),
    algorithm: z.literal(MOBILENET_V4.algorithm),
    analysis_fps: z.literal(MOBILENET_V4.analysis_fps),
    clip_policy: z.object({
      id: z.literal(MOBILENET_V4.clip_policy_id),
      keep_serve_only: z.literal(MOBILENET_V4.keep_serve_only),
      split_merge_max_gap_seconds: z.literal(MOBILENET_V4.split_merge_max_gap_seconds),
      min_play_with_serve_seconds: z.literal(MOBILENET_V4.min_play_with_serve_seconds),
      min_play_without_serve_seconds: z.literal(MOBILENET_V4.min_play_without_serve_seconds),
      max_serve_lead_seconds: z.literal(MOBILENET_V4.max_serve_lead_seconds),
      fallback_lead_seconds: z.literal(MOBILENET_V4.fallback_lead_seconds),
      post_roll_seconds: z.literal(MOBILENET_V4.post_roll_seconds),
      merge_tolerance_seconds: z.literal(MOBILENET_V4.merge_tolerance_seconds),
    }).strict(),
  }).strict(),
  fast_model: z.object({
    model_id: z.literal(MOBILENET_V4.model_id),
    checkpoint_sha256: z.literal(MOBILENET_V4.checkpoint_sha256),
    config_sha256: z.literal(MOBILENET_V4.config_sha256),
    decoder_id: z.literal(MOBILENET_V4.decoder_id),
    preprocessing: z.enum([MOBILENET_V4.preprocessing, MOBILENET_V4.hdr_preprocessing]),
    engine: z.enum(['onnx', 'coreml']),
    provider: z.enum(['directml', 'cpu', 'cpuAndNeuralEngine', 'cpuAndGPU', 'cpuOnly', 'all']),
    model_filename: z.string().min(1),
    model_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    runtime_version: z.string().min(1),
    batch_size: z.number().int().positive().optional(),
    precision: z.enum(['float32', 'float16']).optional(),
    fallback_reason: z.string().min(1).optional(),
    sampling_fps: z.literal(MOBILENET_V4.analysis_fps),
    sampling_frame_count: z.number().int().positive(),
    input_width: z.literal(MOBILENET_V4.input_width),
    input_height: z.literal(MOBILENET_V4.input_height),
  }).strict(),
}).strict().superRefine((result, ctx) => checkMobilenetV4Result(result, ctx, MOBILENET_V4));

type FastClipPolicy = typeof MOBILENET_V4 | typeof MOBILENET_V4_DUAL;

/** Shared checks of MobileNetV4 fast results; default clips must follow ``policy`` within 1e-6 s. */
function checkMobilenetV4Result(
  result: z.infer<typeof mobilenetV4AnalysisResultV5Schema> | z.infer<typeof mobilenetV4AnalysisResultV6Schema>,
  ctx: z.RefinementCtx,
  policy: FastClipPolicy,
): void {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  // Fast results are calibration-free and never claim ball tracking or board counts.
  if (result.calibration || result.table_analysis || result.model_provenance || result.inference_runtime) {
    invalid('Fast results must not include calibration or ball-model provenance');
  }
  const duration = result.video.duration_seconds;
  const streamDuration = result.video.video_duration_seconds !== undefined
    && result.video.video_duration_seconds !== null
    && result.video.video_duration_seconds > 0
    ? Math.min(result.video.video_duration_seconds, duration)
    : duration;
  for (const [i, segment] of result.segments.entries()) {
    if (segment.end_sec > streamDuration + SMALL_EPSILON) invalid('Segments must be source-bound');
    if (i > 0) {
      const previous = result.segments[i - 1]!;
      if (segment.start_sec < previous.end_sec - SMALL_EPSILON || segment.start_frame <= previous.end_frame) {
        invalid('Segments must be ordered and non-overlapping');
      }
    }
  }
  for (const [i, rally] of result.rallies.entries()) {
    if (rally.index !== i + 1 || rally.id !== `rally_${String(i + 1).padStart(3, '0')}`) {
      invalid('Rally identifiers must be sequential');
    }
    if (i > 0 && rally.source_rally_id <= result.rallies[i - 1]!.source_rally_id) {
      invalid('Source rally identifiers must be strictly increasing');
    }
    if (rally.end_time_seconds > streamDuration + SMALL_EPSILON
      || rally.default_clip_end_time_seconds > streamDuration + SMALL_EPSILON) {
      invalid('Rallies and default clips must be source-bound');
    }
    if (i > 0 && rally.start_time_seconds < result.rallies[i - 1]!.end_time_seconds - SMALL_EPSILON) {
      invalid('Rallies must be ordered and non-overlapping');
    }
    for (const [pIdx, phase] of rally.phases.entries()) {
      if (phase.start_sec < rally.start_time_seconds - SMALL_EPSILON
        || phase.end_sec > rally.end_time_seconds + SMALL_EPSILON) {
        invalid('Rally phases must lie within the rally interval');
      }
      if (pIdx > 0) {
        const previousPhase = rally.phases[pIdx - 1]!;
        if (phase.start_sec < previousPhase.end_sec - SMALL_EPSILON || phase.start_frame <= previousPhase.end_frame) {
          invalid('Rally phases must be ordered and non-overlapping');
        }
      }
    }
    const actualHasServe = rally.phases.some((phase) => phase.label === 'serve');
    const actualHasPlay = rally.phases.some((phase) => phase.label === 'play');
    const expectedKind = actualHasServe && actualHasPlay ? 'serve_and_play' : actualHasServe ? 'serve_only' : 'play_only';
    if (rally.has_serve !== actualHasServe || rally.has_play !== actualHasPlay || rally.kind !== expectedKind) {
      invalid('Rally kind and phase flags must match its phases');
    }
    const playSeconds = smallPlayDuration(rally);
    let expectedDefaultStart: number;
    if (rally.kind === 'serve_and_play') {
      if (playSeconds + 1e-9 < policy.min_play_with_serve_seconds) {
        invalid('Serve-and-play rallies require at least 1.5 seconds of play');
      }
      const firstPlay = rally.phases.find((phase) => phase.label === 'play')!;
      expectedDefaultStart = Math.max(rally.start_time_seconds, firstPlay.start_sec - policy.max_serve_lead_seconds);
    } else {
      if (playSeconds + 1e-9 < policy.min_play_without_serve_seconds) {
        invalid('Play-only rallies require at least 2.0 seconds of play');
      }
      expectedDefaultStart = Math.max(0, rally.start_time_seconds - policy.fallback_lead_seconds);
    }
    if (Math.abs(rally.default_clip_start_time_seconds - expectedDefaultStart) > SMALL_EPSILON) {
      invalid(`Default clip start must match ${policy.clip_policy_id} policy`);
    }
    const expectedDefaultEnd = Math.min(streamDuration, rally.end_time_seconds + policy.post_roll_seconds);
    if (Math.abs(rally.default_clip_end_time_seconds - expectedDefaultEnd) > SMALL_EPSILON) {
      invalid(`Default clip end must match ${policy.clip_policy_id} policy`);
    }
  }
}

const fastViewSchema = z.enum(FAST_VIEWS);
const fastViewReasonSchema = z.enum([
  'crop_equals_frame', 'table_inside_crop', 'too_few_reliable_frames', 'table_position_inconsistent',
  'table_too_wide', 'table_near_crop_edge', 'table_off_center', 'insufficient_crop_votes', 'inference_error',
]);
const nullableFraction = finiteNumber.nullable();

const currentViewConstants = z.object(Object.fromEntries(
  Object.entries(TABLENET_D2.view_constants).map(([key, value]) => [key, z.literal(value)]),
) as { [K in keyof typeof TABLENET_D2.view_constants]: z.ZodLiteral<typeof TABLENET_D2.view_constants[K]> }).strict();
const legacyViewConstants = currentViewConstants.omit({ edge_table_ratio: true, edge_free_space_ratio: true });

/** Whole-video rally-model view chosen by TableNet D2 before the scan (diagnostic only). */
export const viewSelectionSchema = z.object({
  method: z.enum(['tablenet_d2_video_v1', TABLENET_D2.view_method]),
  constants: z.union([currentViewConstants, legacyViewConstants]),
  model: z.object({
    id: z.literal(TABLENET_D2.model_id),
    checkpoint_sha256: z.literal(TABLENET_D2.checkpoint_sha256),
    model_filename: z.string().min(1).nullable(),
    model_sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  }).strict(),
  crop_window: z.object({ x0: finiteNumber.min(0).max(1), x1: finiteNumber.min(0).max(1), y0: finiteNumber.min(0).max(1), y1: finiteNumber.min(0).max(1) }).strict(),
  width_threshold: finiteNumber.positive(),
  samples: z.array(z.object({
    index: z.number().int().min(0).max(11),
    requested_time_seconds: finiteNumber.nonnegative().nullable(),
    actual_time_seconds: finiteNumber.nonnegative().nullable(),
    reliable: z.boolean(),
    failure_reason: z.string().min(1).nullable(),
    left: nullableFraction,
    right: nullableFraction,
    top: nullableFraction,
    bottom: nullableFraction,
  }).strict()).max(TABLENET_D2.sample_count),
  segments: z.array(z.object({
    frame_count: z.number().int().min(2).max(12),
    left: finiteNumber, right: finiteNumber, top: finiteNumber, bottom: finiteNumber, width: finiteNumber,
    safe: z.boolean(),
    crop_vote: z.boolean(),
  }).strict()),
  reliable_count: z.number().int().min(0).max(12),
  camera_changes: z.number().int().nonnegative(),
  crop_votes: z.number().int().min(0).max(12),
  view: fastViewSchema,
  reason: fastViewReasonSchema,
  timing: z.object({
    model_load_seconds: finiteNumber.nonnegative(),
    sampling_seconds: finiteNumber.nonnegative(),
    inference_seconds: finiteNumber.nonnegative(),
  }).strict(),
  error: z.string().min(1).optional(),
}).strict().superRefine((value, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  const current = value.method === TABLENET_D2.view_method;
  if (current !== ('edge_table_ratio' in value.constants)) invalid('View method and constants must match');
  if (value.reason === 'table_off_center' && (!current || value.crop_votes < TABLENET_D2.view_constants.min_crop_votes)) {
    invalid('Off-center protection requires a majority of eligible v2 crop votes');
  }
  const cropReasons = new Set(['crop_equals_frame', 'table_inside_crop']);
  if ((value.view === 'center_4x3') !== cropReasons.has(value.reason)) invalid('View selection reason must match the chosen view');
  if (value.reason === 'crop_equals_frame' ? value.samples.length !== 0 : value.samples.length !== TABLENET_D2.sample_count) {
    invalid('View selection must record all twelve samples unless the crop equals the frame');
  }
  if (value.reason === 'table_inside_crop' && value.crop_votes < TABLENET_D2.view_constants.min_crop_votes) {
    invalid('A 4:3 view needs at least seven crop votes');
  }
  if (value.samples.filter((sample) => sample.reliable).length !== value.reliable_count) invalid('Reliable count must match the samples');
  if ((value.reason === 'inference_error') !== (value.error !== undefined)) invalid('Only inference errors carry an error message');
});

export const mobilenetV4AnalysisResultV6Schema = analysisResultBaseSchema.extend({
  schema_version: z.literal(6),
  rallies: z.array(mobilenetV4RallySchema),
  segments: z.array(smallPhaseSchema),
  rally_recognition: z.object({
    method: z.literal('mobilenet_v4'),
    version: z.literal(2),
    model_id: z.literal(MOBILENET_V4_DUAL.model_id),
    decoder_id: z.literal(MOBILENET_V4_DUAL.decoder_id),
    algorithm: z.literal(MOBILENET_V4_DUAL.algorithm),
    analysis_fps: z.literal(MOBILENET_V4_DUAL.analysis_fps),
    clip_policy: z.object({
      id: z.literal(MOBILENET_V4_DUAL.clip_policy_id),
      keep_serve_only: z.literal(MOBILENET_V4_DUAL.keep_serve_only),
      split_merge_max_gap_seconds: z.literal(MOBILENET_V4_DUAL.split_merge_max_gap_seconds),
      min_play_with_serve_seconds: z.literal(MOBILENET_V4_DUAL.min_play_with_serve_seconds),
      min_play_without_serve_seconds: z.literal(MOBILENET_V4_DUAL.min_play_without_serve_seconds),
      max_serve_lead_seconds: z.literal(MOBILENET_V4_DUAL.max_serve_lead_seconds),
      fallback_lead_seconds: z.literal(MOBILENET_V4_DUAL.fallback_lead_seconds),
      post_roll_seconds: z.literal(MOBILENET_V4_DUAL.post_roll_seconds),
      merge_tolerance_seconds: z.literal(MOBILENET_V4_DUAL.merge_tolerance_seconds),
    }).strict(),
    view_selection: viewSelectionSchema,
  }).strict(),
  fast_model: z.object({
    model_id: z.literal(MOBILENET_V4_DUAL.model_id),
    checkpoint_sha256: z.literal(MOBILENET_V4_DUAL.checkpoint_sha256),
    config_sha256: z.literal(MOBILENET_V4_DUAL.config_sha256),
    decoder_id: z.literal(MOBILENET_V4_DUAL.decoder_id),
    view: fastViewSchema,
    preprocessing: z.string().min(1),
    engine: z.enum(['onnx', 'coreml']),
    provider: z.enum(['directml', 'cpu', 'cpuAndNeuralEngine', 'cpuAndGPU', 'cpuOnly', 'all']),
    model_filename: z.string().min(1),
    model_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    runtime_version: z.string().min(1),
    batch_size: z.number().int().positive().optional(),
    precision: z.enum(['float32', 'float16']).optional(),
    fallback_reason: z.string().min(1).optional(),
    sampling_fps: z.literal(MOBILENET_V4_DUAL.analysis_fps),
    sampling_frame_count: z.number().int().positive(),
    input_width: z.number().int().positive(),
    input_height: z.number().int().positive(),
  }).strict(),
}).strict().superRefine((result, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  const model = result.fast_model;
  const view = MOBILENET_V4_DUAL.views[model.view];
  // The chosen view, its model file, input size and preprocessing are one binding.
  const selection = result.rally_recognition.view_selection;
  if (selection.view !== model.view) invalid('Fast model view must match the view selection');
  if (selection.method === TABLENET_D2.view_method) {
    const { x0, x1 } = selection.crop_window;
    const { edge_table_ratio, edge_free_space_ratio, min_crop_votes } = TABLENET_D2.view_constants;
    let edgeVotes = 0;
    if (result.video.width * 3 > result.video.height * 4) {
      for (const segment of selection.segments) {
        if (!segment.crop_vote) continue;
        const width = segment.right - segment.left;
        const gap = Math.min(segment.left - x0, x1 - segment.right);
        const limit = Math.min(width * edge_table_ratio, (x1 - x0 - width) * edge_free_space_ratio);
        if (gap + 1e-12 < limit) edgeVotes += segment.frame_count;
      }
    }
    if ((edgeVotes >= min_crop_votes) !== (selection.reason === 'table_off_center')) {
      invalid('Off-center decision must match the eligible segments');
    }
  }
  if (model.input_width !== view.input_width || model.input_height !== view.input_height) invalid('Fast model input size must match its view');
  if (model.preprocessing !== view.preprocessing && model.preprocessing !== view.hdr_preprocessing) invalid('Fast model preprocessing must match its view');
  const expectedFile = model.engine === 'onnx' ? view.onnx_filename : view.coreml_filename;
  if (model.model_filename !== expectedFile) invalid('Fast model file must be the chosen view\'s Step 1250 model');
  checkMobilenetV4Result(result, ctx, MOBILENET_V4_DUAL);
});

// Saved v6 records can use v1. A newly launched worker must implement the current rule.
export const currentFastAnalysisResultSchema = mobilenetV4AnalysisResultV6Schema.refine(
  result => result.rally_recognition.view_selection.method === TABLENET_D2.view_method,
  'New fast analyses require the current TableNet D2 view method',
);

export const analysisResultSchema = z.union([
  mobilenetV4AnalysisResultV6Schema,
  mobilenetV4AnalysisResultV5Schema,
  mobilenetSmallAnalysisResultV4Schema,
  hybridAnalysisResultV3Schema,
  continuousVisibilityAnalysisResultV3Schema,
  legacyAnalysisResultV1Schema,
  bounceAnalysisResultV2Schema,
  continuousVisibilityAnalysisResultV2Schema,
]);

export const calibrationResultSchema = z.object({
  calibration: calibrationSchema,
  table_analysis: tableAnalysisSchema,
}).strict();

const workerBase = z.object({
  task_id: z.string().uuid(),
});

export const workerEventSchema = z.discriminatedUnion('type', [
  workerBase.extend({
    type: z.literal('progress'),
    stage: z.enum(['probe', 'table_sampling', 'table_model', 'table_inference', 'view_selection', 'load_model', 'provider_fallback', 'analysis', 'candidate_analysis', 'interval_union', 'refinement_analysis', 'postprocess']),
    current: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    percent: finiteNumber.min(0).max(100),
  }).strict(),
  workerBase.extend({
    type: z.literal('result'),
    data: z.union([analysisResultSchema, calibrationResultSchema]),
  }).strict(),
  workerBase.extend({
    type: z.literal('error'),
    code: z.string().min(1),
    message: z.string().min(1),
    recoverable: z.boolean(),
    log_path: z.string().min(1).optional(),
  }).strict(),
]);

const customExportSegmentTimingSchema = z.object({
  start_time_seconds: finiteNumber.nonnegative(),
  end_time_seconds: finiteNumber.positive(),
});

export const customExportSegmentSchema = z.discriminatedUnion('source', [
  customExportSegmentTimingSchema.extend({
    clip_id: z.string().min(1),
    source: z.literal('detected'),
    rally_id: z.string().min(1),
    display_index: z.number().int().positive(),
  }).strict(),
  customExportSegmentTimingSchema.extend({
    clip_id: z.string().min(1),
    source: z.literal('manual'),
    display_index: z.number().int().positive(),
  }).strict(),
]);

export const legacyCustomExportSegmentSchema = customExportSegmentTimingSchema.extend({
  rally_id: z.string().min(1),
}).strict();

export const customExportSegmentInputSchema = z.union([
  customExportSegmentSchema,
  legacyCustomExportSegmentSchema,
]);

export const scoreboardScoreSchema = z.object({
  left: z.number().int().min(0).max(999),
  right: z.number().int().min(0).max(999),
  left_games: z.number().int().min(0).max(999).optional(),
  right_games: z.number().int().min(0).max(999).optional(),
}).strict();

export const scoreboardStyleSchema = z.enum(['classic', 'classic-orange', 'classic-green', 'red-blue']);
export type ScoreboardStyle = z.infer<typeof scoreboardStyleSchema>;

export const scoreboardPositionSchema = z.object({
  x: finiteNumber.min(0).max(1),
  y: finiteNumber.min(0).max(1),
  scale: finiteNumber.min(0.5).max(3).optional(),
  style: scoreboardStyleSchema.optional(),
  left_name: z.string().max(24).regex(/^[^\x00-\x1f\x7f]*$/u).optional(),
  right_name: z.string().max(24).regex(/^[^\x00-\x1f\x7f]*$/u).optional(),
}).strict();

export const exportScoreboardSchema = scoreboardPositionSchema.extend({
  scores: z.array(scoreboardScoreSchema.extend({
    clip_id: z.string().min(1),
    image_data: z.string().max(2_000_000).optional(),
    image_error: z.literal('SCOREBOARD_RENDER_FAILED').optional(),
  }).strict()).min(1),
}).strict();

export type ScoreboardScore = z.infer<typeof scoreboardScoreSchema>;
export type ScoreboardPosition = z.infer<typeof scoreboardPositionSchema>;
export type ExportScoreboard = z.infer<typeof exportScoreboardSchema>;

const allCutSelectionSchema = z.object({
    mode: z.literal('all'),
    pre_roll_seconds: z.union(PRE_ROLL_VALUES.map((value) => z.literal(value))),
    post_roll_seconds: z.union(POST_ROLL_VALUES.map((value) => z.literal(value))),
  }).strict();

const legacyHighlightCutSelectionSchema = z.object({
    mode: z.literal('highlight'),
    highlight_threshold: z.union(HIGHLIGHT_VALUES.map((value) => z.literal(value))),
    pre_roll_seconds: z.union(PRE_ROLL_VALUES.map((value) => z.literal(value))),
    post_roll_seconds: z.union(POST_ROLL_VALUES.map((value) => z.literal(value))),
  }).strict();

const highlightCutSelectionSchema = z.object({
    mode: z.literal('highlight'),
    criterion: z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('bounce_count'),
        threshold: z.union(HIGHLIGHT_VALUES.map((value) => z.literal(value))),
      }).strict(),
      z.object({
        kind: z.literal('duration_tier'),
        tier: z.enum(DURATION_HIGHLIGHT_TIER_VALUES),
      }).strict(),
    ]),
    pre_roll_seconds: z.union(PRE_ROLL_VALUES.map((value) => z.literal(value))),
    post_roll_seconds: z.union(POST_ROLL_VALUES.map((value) => z.literal(value))),
  }).strict();

const customCutSelectionSchema = z.object({
    mode: z.literal('custom'),
    segments: z.array(customExportSegmentInputSchema).min(1),
  }).strict();

export const cutSelectionSchema = z.union([
  allCutSelectionSchema,
  legacyHighlightCutSelectionSchema,
  highlightCutSelectionSchema,
  customCutSelectionSchema,
]);

export const appSettingsSchema = z.object({
  language: z.enum(['zh-CN', 'en']),
  calibration_method: z.enum(['manual', 'automatic']),
  pre_roll_seconds: z.union(PRE_ROLL_VALUES.map((value) => z.literal(value))),
  post_roll_seconds: z.union(POST_ROLL_VALUES.map((value) => z.literal(value))),
  normalize_variable_frame_rate: z.boolean().default(false),
  mac_hardware_decode: z.boolean().optional(),
  mac_hardware_encode: z.boolean().optional(),
  scoreboard_style: scoreboardStyleSchema.optional(),
  analysis_mode: z.enum(ANALYSIS_MODE_VALUES).default(ANALYSIS_MODE_DEFAULT),
}).strict();

export const historySourceSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  size: z.number().int().positive(),
  modified_time_ms: finiteNumber.nonnegative(),
}).strict();

export const customRallyClipSchema = z.object({
  clipId: z.string().min(1),
  source: z.enum(['detected', 'manual']),
  sourceRallyId: z.string().min(1).nullable(),
  rallyIndex: z.number().int().positive(),
  bounceCount: z.number().int().nonnegative().nullable(),
  defaultStart: finiteNumber.nonnegative(),
  defaultEnd: finiteNumber.positive(),
  start: finiteNumber.nonnegative(),
  end: finiteNumber.positive(),
  selected: z.boolean(),
  isSplit: z.boolean().optional(),
  score: scoreboardScoreSchema.optional(),
  winner: z.enum(['left', 'right']).optional(),
}).strict();

export const customEditorDraftSchema = z.object({
  schema_version: z.literal(1),
  clips: z.array(customRallyClipSchema),
  playbackMode: z.enum(['source', 'rallies', 'loop']),
  scoreboard: scoreboardPositionSchema.extend({ enabled: z.boolean() }).strict().optional(),
  outputs: z.object({
    combined_video: z.boolean(), rally_videos: z.boolean(), premiere_xml: z.boolean(),
  }).strict(),
}).strict();

export type CustomEditorDraft = z.infer<typeof customEditorDraftSchema>;

export const historyRecordSchema = z.object({
  schema_version: z.literal(1),
  id: z.string().uuid(),
  analyzed_at: z.string().min(1),
  source: historySourceSchema,
  // Fast analyses are calibration-free; every standard record keeps its calibration.
  calibration: calibrationSchema.optional(),
  analysis: analysisResultSchema,
  visible_in_history: z.boolean().default(true),
  completion_kind: z.enum(['analysis', 'export']).default('analysis'),
  output_path: z.string().min(1).nullable().default(null),
  custom_editor_draft: customEditorDraftSchema.optional(),
  // Optional so records written by older versions remain readable. analyzed_at
  // is the analysis commit time; exports and draft edits record their own time.
  exported_at: z.string().min(1).optional(),
  draft_saved_at: z.string().min(1).optional(),
  draft_revision: z.number().int().positive().optional(),
}).strict();

export const historySummarySchema = z.object({
  schema_version: z.literal(1),
  id: z.string().uuid(),
  analyzed_at: z.string().min(1),
  video_name: z.string().min(1),
  rally_count: z.number().int().nonnegative(),
  duration_seconds: finiteNumber.positive(),
  cover_url: z.string().min(1).nullable(),
  source_status: z.enum(['available', 'missing', 'changed']),
  completion_kind: z.enum(['analysis', 'export']).default('analysis'),
  output_path: z.string().min(1).nullable().default(null),
  /** Groups versions of the same source fingerprint; absent from older Main processes. */
  source_key: z.string().min(1).optional(),
  has_draft: z.boolean().optional(),
  draft_saved_at: z.string().min(1).nullable().optional(),
  exported_at: z.string().min(1).nullable().optional(),
}).strict();

export const exportRequestSchema = z.object({
  analysis_id: z.string().uuid(),
  selection: cutSelectionSchema,
  destination: z.enum(['prompt', 'source']),
  mode_label: z.string().min(1).optional(),
  scoreboard: exportScoreboardSchema.optional(),
  outputs: z.object({
    combined_video: z.boolean(),
    rally_videos: z.boolean(),
    premiere_xml: z.boolean(),
  }).strict().optional(),
}).strict().superRefine((request, context) => {
  if (request.scoreboard && request.selection.mode !== 'custom') {
    context.addIssue({ code: 'custom', message: 'Scoreboards require custom selection', path: ['scoreboard'] });
  }
  const outputs = request.outputs;
  if (!outputs) return;
  if (!outputs.combined_video && !outputs.rally_videos && !outputs.premiere_xml) {
    context.addIssue({ code: 'custom', message: 'At least one export output is required', path: ['outputs'] });
  }
  if (outputs.combined_video && (outputs.rally_videos || outputs.premiere_xml)) {
    context.addIssue({ code: 'custom', message: 'Combined video cannot be requested with custom artifacts', path: ['outputs'] });
  }
  if (request.selection.mode !== 'custom' && (!outputs.combined_video || outputs.rally_videos || outputs.premiere_xml)) {
    context.addIssue({ code: 'custom', message: 'Custom artifacts require custom selection', path: ['outputs'] });
  }
});

export const batchExportRequestSchema = z.object({
  items: z.array(z.object({
    analysis_id: z.string().uuid(),
    selection: z.union([allCutSelectionSchema, legacyHighlightCutSelectionSchema, highlightCutSelectionSchema]),
  }).strict()).min(1),
}).strict().refine((request) => new Set(request.items.map((item) => item.analysis_id)).size === request.items.length, {
  message: 'Batch export analyses must be unique',
});

export type BatchExportRequest = z.infer<typeof batchExportRequestSchema>;
export type BatchExportResult = {
  outputPath: string;
  mediaUrl: string;
  width: number;
  height: number;
  skippedAnalysisIds: string[];
};

export const updateStateSchema = z.object({
  status: z.enum(['idle', 'unsupported', 'checking', 'available', 'skipped', 'downloading', 'downloaded', 'up-to-date', 'error']),
  version: z.string().min(1).nullable(),
  message: z.string().nullable(),
}).strict();

export const componentStatusSchema = z.object({
  analysis: z.object({
    available: z.boolean(),
    version: z.string().nullable(),
    path: z.string().nullable(),
    acceleration: z.enum(['directml', 'cuda', 'cpu', 'coreml', 'unavailable']),
    detail: z.string().nullable(),
  }).strict(),
  media: z.object({
    available: z.boolean(),
    version: z.string().nullable(),
    path: z.string().nullable(),
    active_encoder: z.enum(['libopenh264', 'libx264', 'unavailable']),
    x264_available: z.boolean(),
    detail: z.string().nullable(),
  }).strict(),
}).strict();

export const platformCompatibilitySchema = z.object({
  status: z.enum(['supported', 'unsupported']),
  reason: z.enum([
    'supported',
    'unsupported_platform',
    'unsupported_architecture',
    'unsupported_windows_build',
    'unsupported_macos_version',
    'windows_server',
    'probe_failed',
  ]),
  platform: z.string().min(1),
  architecture: z.string().min(1),
  build_number: z.number().int().positive().nullable(),
  installation_type: z.enum(['Client', 'Server', 'Unknown']),
}).strict();

export type Calibration = z.infer<typeof calibrationSchema>;
export type CalibrationChoice = z.infer<typeof calibrationChoiceSchema>;
export type TableAnalysis = z.infer<typeof tableAnalysisSchema>;
export type BallModelProfile = typeof BALL_MODEL_PROFILE_VALUES[number];
export type AnalysisMode = typeof ANALYSIS_MODE_VALUES[number];
export type AnalysisRequestV1 = z.infer<typeof analysisRequestV1Schema>;
export type AnalysisRequestV2 = z.infer<typeof analysisRequestV2Schema>;
export type AnalysisRequestV3 = z.infer<typeof analysisRequestV3Schema>;
export type AnalysisRequest = z.infer<typeof analysisRequestSchema>;
export type AnalysisRequestV6 = z.infer<typeof analysisRequestV6Schema>;
export type AnalysisRequestV7 = z.infer<typeof analysisRequestV7Schema>;
export type BlurBallAnalysisConfig = z.infer<typeof blurballAnalysisConfigSchema>;
export type BlurBallAnalysisMode = typeof BLURBALL_ANALYSIS_MODE_VALUES[number];
export type RallyRecognitionConfig = z.infer<typeof rallyRecognitionConfigSchema>;
export type RallyRecognitionMethod = typeof RALLY_RECOGNITION_METHOD_VALUES[number];
export type DurationHighlightTier = typeof DURATION_HIGHLIGHT_TIER_VALUES[number];
export type VideoMetadata = z.infer<typeof videoMetadataSchema>;
export type Rally = z.infer<typeof rallySchema>;
export type BounceRally = z.infer<typeof bounceRallySchema>;
export type ContinuousVisibilityRally = z.infer<typeof continuousVisibilityRallySchema>;
export type ContinuousVisibilityBoardCountRally = z.infer<typeof continuousVisibilityBoardCountRallySchema>;
export type AnalysisResultV1 = z.infer<typeof analysisResultSchema>;
export type AnalysisResult = AnalysisResultV1;
export type LegacyAnalysisResultV1 = z.infer<typeof legacyAnalysisResultV1Schema>;
export type BounceAnalysisResultV2 = z.infer<typeof bounceAnalysisResultV2Schema>;
export type ContinuousVisibilityAnalysisResultV2 = z.infer<typeof continuousVisibilityAnalysisResultV2Schema>;
export type ContinuousVisibilityAnalysisResultV3 = z.infer<typeof continuousVisibilityAnalysisResultV3Schema>;
export type HybridAnalysisResultV3 = z.infer<typeof hybridAnalysisResultV3Schema>;
export type MobilenetSmallAnalysisResultV4 = z.infer<typeof mobilenetSmallAnalysisResultV4Schema>;
export type MobilenetSmallRally = z.infer<typeof mobilenetSmallRallySchema>;
export type MobilenetV4AnalysisResultV5 = z.infer<typeof mobilenetV4AnalysisResultV5Schema>;
export type MobilenetV4AnalysisResultV6 = z.infer<typeof mobilenetV4AnalysisResultV6Schema>;
export type ViewSelection = z.infer<typeof viewSelectionSchema>;
export type MobilenetV4Rally = z.infer<typeof mobilenetV4RallySchema>;
export type FastRally = MobilenetSmallRally | MobilenetV4Rally;
export type SmallPhase = z.infer<typeof smallPhaseSchema>;
export type BounceAnalysisResult = LegacyAnalysisResultV1 | BounceAnalysisResultV2 | HybridAnalysisResultV3 | ContinuousVisibilityAnalysisResultV3;

export function rallyRecognitionMethod(result: AnalysisResultV1): RallyRecognitionMethod {
  return result.schema_version !== 1 ? result.rally_recognition.method : 'bounce_events';
}

export function isFastRecognitionMethod(method: RallyRecognitionMethod): method is 'mobilenet_small' | 'mobilenet_v4' {
  return method === 'mobilenet_small' || method === 'mobilenet_v4';
}

export function isFastAnalysisResult(
  result: AnalysisResultV1,
): result is MobilenetSmallAnalysisResultV4 | MobilenetV4AnalysisResultV5 | MobilenetV4AnalysisResultV6 {
  return isFastRecognitionMethod(rallyRecognitionMethod(result));
}

export function hasBounceCounts(result: AnalysisResultV1): result is BounceAnalysisResult {
  const method = rallyRecognitionMethod(result);
  if (isFastRecognitionMethod(method)) return false;
  return method !== 'continuous_visibility' || result.schema_version === 3;
}

/** Highlights are chosen by duration for methods without trustworthy board counts. */
export function usesDurationHighlights(method: RallyRecognitionMethod): boolean {
  return method === 'continuous_visibility' || isFastRecognitionMethod(method);
}
export type CalibrationResultV1 = z.infer<typeof calibrationResultSchema>;
export type WorkerEventV1 = z.infer<typeof workerEventSchema>;
export type CutSelectionV1 = z.infer<typeof cutSelectionSchema>;
export type CustomExportSegment = z.infer<typeof customExportSegmentSchema>;
export type LegacyCustomExportSegment = z.infer<typeof legacyCustomExportSegmentSchema>;
export type CustomExportSegmentInput = z.infer<typeof customExportSegmentInputSchema>;
export type AppSettings = z.infer<typeof appSettingsSchema>;
export type HistorySource = z.infer<typeof historySourceSchema>;
export type HistoryRecordV1 = z.infer<typeof historyRecordSchema>;
export type HistorySummaryV1 = z.infer<typeof historySummarySchema>;
export type ComponentStatus = z.infer<typeof componentStatusSchema>;
export type PlatformCompatibility = z.infer<typeof platformCompatibilitySchema>;
export type ExportRequest = z.infer<typeof exportRequestSchema>;
export type UpdateState = z.infer<typeof updateStateSchema>;

export type CutGroup = {
  rallyIds: string[];
  rawStart: number;
  rawEnd: number;
  start: number;
  end: number;
};

export type TaskProgress = {
  taskId: string;
  kind: 'analysis' | 'calibration' | 'export';
  stage: string;
  percent: number;
  current?: number;
  total?: number;
};

export type ExportTimingInfo = {
  targetSeconds: number;
  actualSeconds: number;
  driftSeconds: number;
  allowedDriftSeconds: number;
  segmentCount: number;
};

export type ExportWarning = {
  code: string;
  message: string;
};

export type ExportOutputColor = {
  video_codec: string | null;
  pixel_format: string | null;
  color_range: string | null;
  color_space: string | null;
  color_transfer: string | null;
  color_primaries: string | null;
  media_fidelity: z.infer<typeof mediaFidelitySchema> | null;
};

export type CombinedVideoExportResult = {
  kind?: 'combined-video';
  taskId: string;
  analysisId: string;
  outputPath: string;
  outputName: string;
  mediaUrl: string;
  timing: ExportTimingInfo;
  warning?: ExportWarning;
  outputMediaFidelity?: z.infer<typeof mediaFidelitySchema>;
  outputColor?: ExportOutputColor;
};

export type CustomArtifactFailure = {
  clipId?: string;
  rallyId?: string;
  rallyIndex?: number;
  code: string;
  message: string;
};

export type CustomArtifactExportFailures = {
  requestedOutputs: { rallyVideos: boolean; premiereXml: boolean };
  failedRallies: CustomArtifactFailure[];
  xmlFailure: CustomArtifactFailure | null;
};

export type CustomArtifactExportResult = {
  kind: 'custom-artifacts';
  taskId: string;
  analysisId: string;
  outputDirectory: string;
  partialSuccess: boolean;
  requestedOutputs?: CustomArtifactExportFailures['requestedOutputs'];
  rallyVideos: Array<{
    clipId: string;
    rallyId?: string;
    rallyIndex: number;
    outputPath: string;
    outputColor?: ExportOutputColor;
  }>;
  failedRallies: CustomArtifactFailure[];
  premiereXml: {
    outputPath: string;
    quantizedForVfr: boolean;
  } | null;
  xmlFailure: CustomArtifactFailure | null;
};

export type ExportResult = CombinedVideoExportResult | CustomArtifactExportResult;
