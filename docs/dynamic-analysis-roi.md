# Dynamic Analysis ROI

TTcut derives a fixed per-video analysis rectangle from the existing manual or
automatic four-corner table calibration. The rectangle affects only the frames
fed to TrackNet; source media, trajectory coordinates, rally timestamps, and
final exports remain in the original video coordinate system.

## Geometry

- The current calibrated `274 cm x 152.5 cm` plane is expanded by `35 cm` and
  `25 cm` on each corresponding axis.
- The expanded quadrilateral is mapped to the source frame and wrapped in an
  outer bounding rectangle.
- The top boundary is extended upward by `0.5` times the longer of the two
  projected table-length edges.
- The result is clipped to the source-frame bounds. Empty or invalid geometry
  is `ANALYSIS_ROI_FAILED`.

## Model input

TrackNet keeps its sequence length, background mode, batch size, and checkpoint.
The ROI starts from the former full-frame `512x288` per-axis scale, then applies
the adopted `1.25x` multiplier and rounds up to an 8-pixel-compatible tensor
size. For the Istanbul ROI this produces the production default `280x160`.
Heatmap points are mapped through the ROI scale and origin before existing
trajectory, bounce, and rally processing. The comparison reports
CUDA-synchronised model-forward time separately from Predictor and post-load
end-to-end wall time. Checkpoint loading is measured once in
`run_config.model_load_seconds` and excluded from both variants because both
runs share the same loaded checkpoint.

## Istanbul 2026 validation

The specified 1920x1080, 20,131-frame video was analysed twice on CUDA with the
same checkpoint and batch size.

| Measurement | Full frame | Initial 224x128 experiment | Conservative 75%/35% comparison* |
| --- | ---: | ---: | ---: |
| Tensor | 512x288 | 224x128 | 360x168 |
| Tensor pixel ratio | 100% | 19.44% | 41.02% |
| Pure model-forward time | 88.895 s | 19.756 s | — |
| Predictor wall time | 282.636 s | 108.710 s | 150.140 s |
| Post-load end-to-end wall time | 282.670 s | 108.736 s | — |
| Predictor average FPS | 71.23 | 185.18 | 134.08 |
| Visible frames | 5,383 | 4,824 | 5,219 |
| Bounce candidates | 151 | 161 | 150 |
| Rally groups | 38 | 38 | 38 |

For the requested ROI, jointly visible detections differed from the full-frame
baseline by a median of 1.41 source pixels and a 95th percentile of 3.61 pixels.
However, the requested ROI produced 559 fewer visible frames, 66 baseline-only
bounce frames, and 76 ROI-only bounce frames, so it is not evidence of accuracy
equivalence. Both runs produced 38 rally groups. The conservative comparison
produced 164 fewer visible frames while retaining a substantial speed improvement.

`*` The conservative run is a test-only margin override; its recorded wall time
predates the split timing fields, so it is intentionally not presented as a pure
model-forward or end-to-end measurement.

The source video's SHA-256 was
`9bf7676b1a3a400d3318f26393f263b73fe2c834692d35ac66f4fa33c42083ed`
before and after both analyses.

The adopted production default is now the `280x160` ROI size from the
resolution sweep below.

## Annotated videos

The diagnostic videos use the original `1920x1080`, `60 FPS`, `20,131`-frame
timeline and retain the source audio. The archive contains the full-frame and
dynamic ROI trajectory videos, the two additional sweep videos, and their
preview images. [Archived ROI media](https://github.com/WeiyePlayer/TTcut/tree/9b677be09771d9868f52ab34daa0640de3b679c9/artifacts)

See the [baseline metrics](benchmarks/dynamic-roi/metrics.json) and the
[conservative comparison metrics](benchmarks/dynamic-roi/conservative-metrics.json).

## ROI resolution sweep

Using the same ROI, checkpoint, CUDA device, batch size, sequence length, and
background mode, the ROI-only sweep was run at all three tensor sizes. The
existing `224x128` annotated video was not regenerated; the two larger sizes
received new annotated videos.

| Tensor | Input pixel ratio | Predictor time | Predictor FPS | Visible frames | Bounce candidates | Rally groups | Predictor reduction vs full frame |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Full-frame `512x288` | 100% | 259.460 s | 77.59 | 5,383 | 151 | 38 | baseline |
| ROI `224x128` | 19.44% | 105.619 s | 190.60 | 4,824 | 161 | 38 | 59.29% |
| ROI `280x160` | 30.38% | 125.343 s | 160.61 | 5,135 | 165 | 41 | 51.69% |
| ROI `336x192` | 43.75% | 148.829 s | 135.26 | 4,837 | 157 | 38 | 42.64% |

Relative to the existing `224x128` run, `280x160` recovered 311 visible
frames, but also changed the result to 41 rally groups. `336x192` recovered
only 13 visible frames and kept 38 rally groups, while its median source-point
difference from `224x128` was 1.41 px and its 95th percentile was 4.24 px.
These are comparison results, not an accuracy guarantee.

See the [resolution sweep report](benchmarks/dynamic-roi/resolution_comparison.json).
