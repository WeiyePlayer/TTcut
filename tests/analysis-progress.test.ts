import { describe, expect, it } from 'vitest';
import { overallAnalysisProgress, overallCalibrationProgress } from '../src/domain/analysis-progress';

describe('analysis progress mapping', () => {
  it('keeps the manual BlurBall analysis mapping unchanged', () => {
    expect(overallAnalysisProgress('load_model', 100)).toBe(10);
    expect(overallAnalysisProgress('analysis', 50)).toBe(53);
    expect(overallAnalysisProgress('postprocess', 100)).toBe(100);
  });

  it('reserves 5% for automatic calibration and 95% for analysis', () => {
    // TableNet D2 loads first, then samples and infers.
    expect(overallAnalysisProgress('table_model', 100, 'automatic')).toBe(1);
    expect(overallAnalysisProgress('table_sampling', 50, 'automatic')).toBe(2);
    expect(overallAnalysisProgress('table_inference', 100, 'automatic')).toBe(5);
    expect(overallAnalysisProgress('load_model', 100, 'automatic')).toBe(5);
    expect(overallAnalysisProgress('analysis', 50, 'automatic')).toBe(52.5);
    expect(overallAnalysisProgress('postprocess', 100, 'automatic')).toBe(100);
  });

  it('chooses the fast-mode view before loading the rally model', () => {
    expect(overallAnalysisProgress('view_selection', 0, 'none')).toBe(0);
    expect(overallAnalysisProgress('view_selection', 100, 'none')).toBe(5);
    expect(overallAnalysisProgress('load_model', 100, 'none')).toBe(7);
    expect(overallAnalysisProgress('view_selection', 100, 'none', 'full', 'normalized')).toBe(28);
    expect(overallAnalysisProgress('analysis', 0, 'none', 'full', 'normalized')).toBe(29);
  });

  it('treats precalibrated analysis as BlurBall-only work', () => {
    expect(overallAnalysisProgress('load_model', 100, 'precalibrated')).toBe(10);
    expect(overallAnalysisProgress('analysis', 50, 'precalibrated')).toBe(53);
  });

  it('maps provider fallback to the existing analysis restart boundary', () => {
    expect(overallAnalysisProgress('provider_fallback', 0, 'manual')).toBe(10);
    expect(overallAnalysisProgress('provider_fallback', 0, 'automatic')).toBe(5);
    expect(overallAnalysisProgress('provider_fallback', 0, 'precalibrated', 'full', 'normalized')).toBe(25);
    expect(overallAnalysisProgress('provider_fallback', 0, 'automatic', 'full', 'normalized')).toBe(30);
    expect(overallAnalysisProgress('provider_fallback', 0, 'precalibrated', 'two_stage')).toBe(10);
  });

  it('reserves the first 25% for CFR preparation in a pre-calibrated VFR run', () => {
    expect(overallAnalysisProgress('analysis', 0, 'precalibrated', 'full', 'normalized')).toBe(25);
    expect(overallAnalysisProgress('analysis', 100, 'precalibrated', 'full', 'normalized')).toBe(96);
    expect(overallAnalysisProgress('postprocess', 100, 'precalibrated', 'full', 'normalized')).toBe(100);
  });

  it('reserves 5% for calibration and 25% for CFR preparation in an automatic VFR run', () => {
    expect(overallAnalysisProgress('table_inference', 100, 'automatic', 'full', 'normalized')).toBe(5);
    expect(overallAnalysisProgress('analysis', 0, 'automatic', 'full', 'normalized')).toBe(30);
    expect(overallAnalysisProgress('analysis', 100, 'automatic', 'full', 'normalized')).toBe(100);
  });

  it('keeps two-stage progress monotonic across candidate and refinement passes', () => {
    expect(overallAnalysisProgress('candidate_analysis', 100, 'precalibrated', 'two_stage')).toBe(55);
    expect(overallAnalysisProgress('interval_union', 100, 'precalibrated', 'two_stage')).toBe(56);
    expect(overallAnalysisProgress('refinement_analysis', 0, 'precalibrated', 'two_stage')).toBe(56);
    expect(overallAnalysisProgress('refinement_analysis', 100, 'precalibrated', 'two_stage')).toBe(96);
    expect(overallAnalysisProgress('postprocess', 100, 'precalibrated', 'two_stage')).toBe(100);
  });

  it('maps the three automatic calibration stages onto one continuous bar', () => {
    expect(overallCalibrationProgress('table_model', 0)).toBe(0);
    expect(overallCalibrationProgress('table_model', 100)).toBe(5);
    expect(overallCalibrationProgress('table_sampling', 0)).toBe(5);
    expect(overallCalibrationProgress('table_sampling', 100)).toBe(60);
    expect(overallCalibrationProgress('table_inference', 50)).toBe(80);
    expect(overallCalibrationProgress('table_inference', 100)).toBe(100);
  });
});
