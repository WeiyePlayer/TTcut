#pragma once
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct TTReader TTReader;
typedef struct { const uint8_t *bytes; int width, height, stride; int64_t index; double time; } TTFrame;
typedef struct { double x, y, confidence; } TTDetection;
const char *tt_last_error(void);
int tt_last_error_is_hardware_decode(void);
TTReader *tt_reader_open(const char *path, int rotation, int hdr, double fps, int videoToolbox);
/* Fast mode: software decode through the same FFmpeg chain as the Python worker
   (setpts, fps=sampleFps, optional tone map, area scale to bgr24). */
TTReader *tt_reader_open_sampled(const char *path, int rotation, int hdr, double fps, int sampleFps);
int tt_reader_next(TTReader *, TTFrame *);
int tt_reader_seek(TTReader *, double seconds);
void tt_reader_close(TTReader *);
int tt_prepare_blurball(const TTFrame *, int x, int y, int width, int height, int modelWidth, int modelHeight, float *output);
int tt_prepare_table(const TTFrame *, float *output);
/* INTER_AREA to height 256, JPEG quality 95 round trip, RGB ImageNet CHW float32. */
int tt_prepare_mobilenet_small(const TTFrame *, int modelWidth, float *output);
int tt_table_peak_candidates(const float *, int width, int height, int imageWidth, int imageHeight, float threshold, TTDetection *out, int capacity);
int tt_decode_heatmap(const float *, int width, int height, float threshold, int roiX, int roiY, int roiWidth, int roiHeight, TTDetection *out, int capacity);
#ifdef __cplusplus
}
#endif
