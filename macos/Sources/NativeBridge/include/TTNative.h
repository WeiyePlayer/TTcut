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
   (upright rotation, setpts, fps=sampleFps:start_time=0:round=near, optional tone map, then
   view 0: center 4:3 crop + bicubic scale to 340x255; view 1: aspect-fit bicubic scale into
   448x252 + centred black padding; rgb24). */
TTReader *tt_reader_open_sampled(const char *path, int rotation, int hdr, double fps, int sampleFps, int fullFrame);
int tt_reader_next(TTReader *, TTFrame *);
/* Decode forward up to maxFrames without filtering frames whose timestamp < minTimestamp.
   Returns 1 on a matching frame, 0 on EOF, -2 if maxFrames was reached, -1 on error. */
int tt_reader_next_at(TTReader *, double minTimestamp, int maxFrames, TTFrame *);
int tt_reader_seek(TTReader *, double seconds);
void tt_reader_close(TTReader *);
int tt_prepare_blurball(const TTFrame *, int x, int y, int width, int height, int modelWidth, int modelHeight, float *output);
/* TableNet D2: BGR frame -> RGB, area-resize to the thumbnail, letterbox into 512x288 (pad 114),
   ImageNet CHW float32. The letterbox comes from TableNetD2.Letterbox (Pillow thumbnail rule). */
int tt_prepare_tablenet_d2(const TTFrame *, int thumbWidth, int thumbHeight, double scale, double offsetX, double offsetY, float *output);
/* Direct ImageNet CHW float32 normalization of a 340x255 or 448x252 rgb24 frame. */
int tt_prepare_mobilenet_v4(const TTFrame *, float *output);
int tt_decode_heatmap(const float *, int width, int height, float threshold, int roiX, int roiY, int roiWidth, int roiHeight, TTDetection *out, int capacity);
#ifdef __cplusplus
}
#endif
